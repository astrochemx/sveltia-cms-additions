import { DatabaseSync } from 'node:sqlite';

import { Kysely } from 'kysely';

import { LATEST_SCHEMA_VERSION, migrations } from '../../../migrations/index.js';
import { createSchemaGate } from '../../core/db/migrate.js';
import { getGitProvider } from '../../core/git-provider.js';
import { runDueJobs } from '../../core/jobs.js';
import { createTaskRunner } from '../../core/tasks.js';
import { github } from '../../git/github/index.js';
import { createPlatformBase } from '../platform-base.js';

import { createNodeSqliteDialect, createNodeSqliteRunner } from './sqlite.js';

/**
 * A platform that keeps everything in one Node process: a single tenant in an in-memory SQLite
 * database, rate limits in a map, background jobs run by hand, and, optionally, live updates that
 * are only recorded. It runs the core on Node, for the tests, and shows what a platform provides.
 * @import { OutgoingEmail, Platform, RateLimitResult, Realtime, TenantContext } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 */

/**
 * A message sent to the open tabs, as recorded.
 * @typedef {{ type: 'broadcast', message: Record<string, any> } |
 * { type: 'disconnect', userId: string } |
 * { type: 'disconnect_session', sessionId: string }} RecordedMessage
 */

/**
 * Create an in-memory platform.
 * @param {object} [options] Options.
 * @param {boolean} [options.realtime] Whether to have live updates, which are recorded in
 * `messages` rather than sent. Without them, the CMS polls.
 * @param {(message: Record<string, any>) => void} [options.onBroadcast] Function called with every
 * message sent to the open tabs.
 * @param {GitProvider[]} [options.gitProviders] Git providers, the default first; GitHub by
 * default.
 * @param {boolean} [options.email] Whether email can be sent. Emails are recorded in `emails`
 * rather than sent, and `failEmail` makes the next ones fail.
 * @returns {{ platform: Platform, gitProviders: GitProvider[], database: DatabaseSync,
 * wakeUps: number[], messages: RecordedMessage[], emails: OutgoingEmail[],
 * failEmail: (error: Error | null) => void, settle: () => Promise<void>,
 * runJobs: (env: Record<string, any>) => Promise<number | null>, reset: () => void,
 * forgetRateLimits: (prefix: string) => void }} The platform, its database, the times it was asked
 * to run the jobs by, the messages sent to the tabs and the emails sent; a function that makes
 * sending email fail, one that waits for the tasks run in the background, and one that runs the
 * jobs; one that forgets the rate limits, wake-ups, messages and emails, and makes sending email
 * work again; and one that forgets the rate limits whose keys start with a prefix.
 */
export const createMemoryPlatform = ({
  realtime = false,
  onBroadcast,
  gitProviders = [github],
  email = false,
} = {}) => {
  const database = new DatabaseSync(':memory:');
  const db = new Kysely({ dialect: createNodeSqliteDialect(database) });
  const authDatabase = { dialect: createNodeSqliteDialect(database), type: 'sqlite' };
  /** @type {Map<string, { count: number, resetAt: number }>} */
  const counters = new Map();
  const tasks = createTaskRunner();
  /** @type {number[]} */
  const wakeUps = [];
  /** @type {RecordedMessage[]} */
  const messages = [];
  /** @type {OutgoingEmail[]} */
  const emails = [];
  /** @type {Error | null} */
  let emailError = null;
  /**
   * Migrates the database before its first use.
   */
  const schema = createSchemaGate(
    () => createNodeSqliteRunner(database),
    migrations,
    LATEST_SCHEMA_VERSION,
  );

  /** @type {Realtime} */
  const recorder = {
    kind: 'websocket',
    /**
     * Connections can’t be opened in memory.
     * @returns {Promise<Response>} Error.
     */
    connect: async () => new Response(null, { status: 501 }),
    /**
     * Record a message to every tab.
     * @param {Record<string, any>} _env Bindings.
     * @param {Record<string, any>} message Message.
     * @returns {Promise<void>}
     */
    broadcast: async (_env, message) => {
      messages.push({ type: 'broadcast', message });
      onBroadcast?.(message);
    },
    /**
     * Record that a user’s connections were closed.
     * @param {Record<string, any>} _env Bindings.
     * @param {string} userId User ID.
     * @returns {Promise<void>}
     */
    disconnectUser: async (_env, userId) => {
      messages.push({ type: 'disconnect', userId });
    },
    /**
     * Record that a session’s connections were closed.
     * @param {Record<string, any>} _env Bindings.
     * @param {string} sessionId Session ID.
     * @returns {Promise<void>}
     */
    disconnectSession: async (_env, sessionId) => {
      messages.push({ type: 'disconnect_session', sessionId });
    },
  };

  /** @type {Platform} */
  const platform = {
    name: 'memory',
    /**
     * Get the URL the service is reached at: the request’s origin.
     * @param {Request} request Request.
     * @returns {string} URL.
     */
    getBaseURL: (request) => new URL(request.url).origin,
    ...createPlatformBase({
      /**
       * Migrate the database before its first use.
       * @returns {Promise<void>}
       */
      ensureSchema: () => schema.ensure(),
      /**
       * Get the one tenant.
       * @returns {TenantContext} Tenant.
       */
      getTenant: () => ({ db, authDatabase }),
      tasks,
    }),
    rateLimits: {
      /**
       * Count a request against a fixed-window rate limit.
       * @param {Record<string, any>} _env Bindings.
       * @param {string} key Counter key.
       * @param {{ limit: number, windowSeconds: number }} options Options.
       * @returns {Promise<RateLimitResult>} Result.
       */
      consume: async (_env, key, { limit, windowSeconds }) => {
        const now = Date.now();
        let counter = counters.get(key);

        if (!counter || counter.resetAt <= now) {
          counter = { count: 0, resetAt: now + windowSeconds * 1000 };
          counters.set(key, counter);
        }

        if (counter.count >= limit) {
          return { allowed: false, retryAfter: Math.ceil((counter.resetAt - now) / 1000) };
        }

        counter.count += 1;

        return { allowed: true, retryAfter: 0 };
      },
      /**
       * Take back a counted request.
       * @param {Record<string, any>} _env Bindings.
       * @param {string} key Counter key.
       * @returns {Promise<void>}
       */
      refund: async (_env, key) => {
        const counter = counters.get(key);

        if (counter && counter.count > 0) {
          counter.count -= 1;
        }
      },
    },
    scheduler: {
      /**
       * Record when the jobs should run by; the caller runs them with `runJobs`.
       * @param {Record<string, any>} _env Bindings.
       * @param {number} at Time.
       * @returns {Promise<void>}
       */
      wakeAt: async (_env, at) => {
        wakeUps.push(at);
      },
    },
    realtime: realtime ? recorder : null,
    mailer: email
      ? {
          /**
           * Email can always be sent.
           * @returns {boolean} `true`.
           */
          isAvailable: () => true,
          /**
           * Record an email, or fail as asked.
           * @param {Record<string, any>} _env Bindings.
           * @param {OutgoingEmail} message Email.
           * @returns {Promise<void>}
           */
          send: async (_env, message) => {
            if (emailError) {
              throw emailError;
            }

            emails.push(message);
          },
        }
      : null,
  };

  return {
    platform,
    gitProviders,
    database,
    wakeUps,
    messages,
    emails,
    /**
     * Make sending email fail with an error, or work again.
     * @param {Error | null} error Error, or `null`.
     */
    failEmail: (error) => {
      emailError = error;
    },
    settle: tasks.settle,
    /**
     * Forget the rate limits whose keys start with a prefix, as if their windows had ended.
     * @param {string} prefix Key prefix.
     */
    forgetRateLimits: (prefix) => {
      [...counters.keys()]
        .filter((key) => key.startsWith(prefix))
        .forEach((key) => counters.delete(key));
    },
    /**
     * Run the background jobs, as a scheduled function would.
     * @param {Record<string, any>} env Bindings.
     * @returns {Promise<number | null>} When the next job is due, if any.
     */
    runJobs: async (env) => {
      await schema.ensure();

      return runDueJobs({
        db,
        adminSecret: env.ADMIN_SECRET,
        gitProvider: await getGitProvider(db, gitProviders),
        platform,
        env,
        ...(realtime
          ? {
              // Connections can’t be opened in memory, so none is open
              liveConnections: [],
              /**
               * Record a message to every tab.
               * @param {Record<string, any>} message Message.
               * @returns {Promise<void>}
               */
              broadcast: (message) => recorder.broadcast(env, message),
            }
          : {}),
      });
    },
    /**
     * Forget the rate limits, wake-ups, messages and emails, and make sending email work again.
     */
    reset: () => {
      counters.clear();
      wakeUps.length = 0;
      messages.length = 0;
      emails.length = 0;
      emailError = null;
    },
  };
};
