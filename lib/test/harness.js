import { runDurableObjectAlarm, runInDurableObject } from 'cloudflare:test';
import { env, exports } from 'cloudflare:workers';
import { Kysely } from 'kysely';

import { createSqliteDialect } from '../platforms/cloudflare/kysely-dialect.js';
import {
  DEFAULT_TENANT,
  getRegistryObject,
  getTenantObject,
} from '../platforms/cloudflare/tenants.js';

/**
 * What the tests run against on Cloudflare: the Worker, with the default tenant’s Durable Object.
 * The Node project of the tests swaps this module for `harness.node.js`, which runs the core on the
 * in-memory platform instead.
 * @import { Database, SqlRunner } from '../types.js';
 */

/**
 * Get the database of a Durable Object instance, for a test to read and write, through Kysely like
 * the core, or with SQL. Every call runs in the instance, against the database it uses itself.
 * @param {DurableObjectStub<any>} stub Instance.
 * @returns {Database & SqlRunner} Database.
 */
export const getObjectDatabase = (stub) => {
  const dialect = createSqliteDialect({
    /**
     * Run a query compiled here with the instance’s own Kysely.
     * @param {import('kysely').CompiledQuery} query Query.
     * @returns {Promise<import('kysely').QueryResult<any>>} Result.
     */
    executeQuery: (query) =>
      runInDurableObject(stub, (instance) => instance.db.executeQuery(query)),
    /**
     * Streaming isn’t needed.
     * @returns {AsyncIterableIterator<any>} Never.
     */
    // eslint-disable-next-line require-yield
    streamQuery: async function* streamQuery() {
      throw new Error('Not supported.');
    },
  });

  // Each method of the runner, run in the instance with its own runner
  const runner = /** @type {SqlRunner} */ (
    Object.fromEntries(
      /** @type {(keyof SqlRunner)[]} */ (['all', 'first', 'run', 'batch']).map((method) => [
        method,
        /**
         * Run the method in the instance.
         * @param {...any} args Arguments.
         * @returns {Promise<any>} Result.
         */
        (...args) =>
          runInDurableObject(stub, (instance) =>
            /** @type {any} */ (instance.sqlRunner)[method](...args),
          ),
      ]),
    )
  );

  return Object.assign(new Kysely({ dialect }), runner);
};

/**
 * Get an empty database of its own for a test file, in a Durable Object instance no request goes
 * to.
 * @param {string} name Name, unique to the test file.
 * @returns {Database & SqlRunner} Database.
 */
export const getTestDatabase = (name) =>
  getObjectDatabase(env.DURABLE_OBJECT.get(env.DURABLE_OBJECT.idFromName(`test:${name}`)));

/**
 * Get the Durable Object of the default tenant, the one a single-site deployment has.
 * @returns {DurableObjectStub<any>} Stub.
 */
export const getDefaultTenantObject = () => getTenantObject(env, DEFAULT_TENANT);

/**
 * Database of the default tenant, which the requests of the tests go to.
 */
export const db = getObjectDatabase(getDefaultTenantObject());

/**
 * `ADMIN_SECRET` of the test Worker.
 */
export const { ADMIN_SECRET } = /** @type {{ ADMIN_SECRET: string }} */ (env);

/**
 * Send a request to the Worker.
 * @param {string} path Path.
 * @param {RequestInit} [init] Request options.
 * @returns {Promise<Response>} Response.
 */
export const request = (path, init) =>
  exports.default.fetch(`https://additions.example${path}`, init);

/**
 * Empty the given tables of a Durable Object instance, leaving out those it hasn’t created yet:
 * an instance creates them on first use.
 * @param {DurableObjectState} state State of the instance.
 * @param {string[]} tables Table names.
 */
const emptyTables = (state, tables) => {
  tables.forEach((table) => {
    const [{ count }] = state.storage.sql
      .exec("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?", table)
      .toArray();

    if (count) {
      state.storage.sql.exec(`DELETE FROM ${table}`);
    }
  });
};

/** @type {WebSocket[]} */
const sockets = [];

/**
 * Emails sent through the `EMAIL` binding, as the core’s mailer gave them.
 * @type {import('../types.js').OutgoingEmail[]}
 */
const sentEmails = [];

/**
 * Error code the binding fails with, if any. See {@link failEmail}.
 * @type {import('../core/email-error.js').EmailErrorCode | null}
 */
let emailErrorCode = null;

/**
 * Email Service’s error code for each of the core’s.
 * @type {Record<import('../core/email-error.js').EmailErrorCode, string | undefined>}
 */
const BINDING_ERROR_CODES = {
  sender_not_verified: 'E_SENDER_NOT_VERIFIED',
  recipient_not_allowed: 'E_RECIPIENT_PLAN_RESTRICTED',
  recipient_suppressed: 'E_RECIPIENT_SUPPRESSED',
  rate_limited: 'E_DAILY_LIMIT_EXCEEDED',
  send_failed: undefined,
};

/**
 * A stand-in for the `EMAIL` binding, which records the emails rather than sending them. The
 * Durable Object runs in the tests’ isolate, so it can be swapped in.
 */
const emailBinding = {
  /**
   * Record an email, or fail as asked.
   * @param {Record<string, any>} message Message, as the binding takes it.
   * @returns {Promise<{ messageId: string }>} Result.
   */
  send: async ({ from, to, subject, text }) => {
    if (emailErrorCode) {
      throw Object.assign(new Error(`Failed: ${emailErrorCode}`), {
        code: BINDING_ERROR_CODES[emailErrorCode],
      });
    }

    sentEmails.push({
      from:
        typeof from === 'string'
          ? { address: from, name: '' }
          : { address: from.email, name: from.name },
      to,
      subject,
      text,
    });

    return { messageId: `<${crypto.randomUUID()}@additions.example>` };
  },
};

/**
 * Get the emails sent so far, once the tasks run in the background have finished.
 * @returns {Promise<import('../types.js').OutgoingEmail[]>} Emails.
 */
export const getSentEmails = async () => {
  await runInDurableObject(getDefaultTenantObject(), (instance) =>
    instance.waitForBackgroundTasks(),
  );

  return [...sentEmails];
};

/**
 * Forget the rate limit counters of the default tenant whose keys start with a prefix, as if their
 * windows had ended.
 * @param {string} prefix Key prefix.
 * @returns {Promise<void>}
 */
export const forgetRateLimits = async (prefix) => {
  await runInDurableObject(getDefaultTenantObject(), (_instance, state) => {
    state.storage.sql.exec(
      'DELETE FROM rate_limit WHERE substr(key, 1, ?) = ?',
      prefix.length,
      prefix,
    );
  });
};

/**
 * Make sending email fail, or work again.
 * @param {import('../core/email-error.js').EmailErrorCode | null} code Why it fails, or `null`.
 */
export const failEmail = (code) => {
  emailErrorCode = code;
};

/**
 * Run the background jobs, as the alarm does when it goes off.
 * @returns {Promise<boolean>} Whether an alarm was set.
 */
export const runJobs = () => runDurableObjectAlarm(getDefaultTenantObject());

/**
 * Open a tab’s connection, and collect the messages sent to every tab.
 * @param {string} token Session token.
 * @param {string} origin Origin of the CMS, which must be allowed.
 * @returns {Promise<any[]>} Messages received, filled in as they come.
 */
export const listen = async (token, origin) => {
  const headers = { Authorization: `Bearer ${token}`, Origin: origin };
  const { ticket } = await (await request('/v1/socket/ticket', { method: 'POST', headers })).json();
  const response = await request(`/v1/socket?ticket=${ticket}`, {
    headers: { Upgrade: 'websocket', Origin: origin },
  });
  const ws = /** @type {WebSocket} */ (response.webSocket);
  /** @type {any[]} */
  const messages = [];

  ws.accept();
  ws.addEventListener('message', ({ data }) => {
    messages.push(JSON.parse(/** @type {string} */ (data)));
  });
  sockets.push(ws);

  return messages;
};

/**
 * Reset what the platform keeps outside the tenant’s tables between tests: the rate limits, the
 * open connections, the alarm, the emails sent and the tenants a test has created.
 * @returns {Promise<void>}
 */
export const resetPlatform = async () => {
  sockets.splice(0).forEach((ws) => ws.close());
  sentEmails.length = 0;
  emailErrorCode = null;
  await runInDurableObject(getDefaultTenantObject(), async (instance, state) => {
    await instance.waitForBackgroundTasks();
    // eslint-disable-next-line no-param-reassign
    instance.env.EMAIL = emailBinding;
    emptyTables(state, ['rate_limit']);
    state.getWebSockets().forEach((ws) => ws.close(1000, 'Test reset'));
    await state.storage.deleteAlarm();
  });

  // The tenants a test has created, and the counters shared by every tenant
  const registry = getRegistryObject(env);

  await Promise.all(
    (await registry.listTenants()).map(async ({ id }) => {
      await getTenantObject(env, id).deleteTenant();
      await registry.removeTenant(id);
    }),
  );
  await runInDurableObject(registry, (_instance, state) => {
    emptyTables(state, ['rate_limit']);
  });
};
