import { Kysely } from 'kysely';
import { vi } from 'vitest';

import { createApp } from '../core/app.js';
import { createMemoryPlatform } from '../platforms/memory/index.js';
import { createNodeSqliteDialect, createNodeSqliteRunner } from '../platforms/memory/sqlite.js';

import { jsonRequestInit } from './request.js';

/**
 * A site of its own on the in-memory platform, for the Node tests that need a platform set up
 * differently from the shared one in `harness.node.js`, e.g. with another Git provider. The shared
 * one is made with {@link createSite} too.
 * @import { Database, SqlRunner } from '../types.js';
 */

/**
 * `ADMIN_SECRET` of the tests, the same as the Worker’s in `vitest.config.js`.
 */
export const ADMIN_SECRET = 'test-admin-secret-0123456789abcdefghijklmnopqrstuvwxyz';

/**
 * Bindings the app gets.
 */
export const env = { ADMIN_SECRET };

/**
 * Function that sends a JSON request to a site.
 * @typedef {(method: string, path: string, options?: { body?: any, token?: string, origin?:
 * string }) => Promise<Response>} SendRequest
 */

/**
 * Wrap a `node:sqlite` database for a test to read and write, through Kysely like the core, or with
 * SQL.
 * @param {import('node:sqlite').DatabaseSync} database Database.
 * @returns {Database & SqlRunner} Database.
 */
export const wrapDatabase = (database) =>
  Object.assign(new Kysely({ dialect: createNodeSqliteDialect(database) }), {
    ...createNodeSqliteRunner(database),
  });

/**
 * Create the core on a platform of its own.
 * @param {Parameters<typeof createMemoryPlatform>[0]} [options] Options of the platform, e.g. its
 * Git providers.
 * @returns {{ memory: ReturnType<typeof createMemoryPlatform>, db: Database & SqlRunner, request:
 * (path: string, init?: RequestInit) => Promise<Response>, send: SendRequest, advanceAndRunJobs:
 * (ms: number) => Promise<number | null> }} Site.
 */
export const createSite = (options) => {
  const memory = createMemoryPlatform(options);
  const app = createApp(memory.platform, { gitProviders: memory.gitProviders });

  /**
   * Send a request to the app.
   * @param {string} path Path.
   * @param {RequestInit} [init] Request options.
   * @returns {Promise<Response>} Response.
   */
  const request = async (path, init) =>
    app.fetch(new Request(`https://additions.example${path}`, init), env);

  return {
    memory,
    db: wrapDatabase(memory.database),
    request,
    /**
     * Send a JSON request, always from the same IP address.
     * @param {string} method Method.
     * @param {string} path Path.
     * @param {{ body?: any, token?: string, origin?: string }} [options] Options.
     * @returns {Promise<Response>} Response.
     */
    send: (method, path, { body, token, origin } = {}) =>
      request(path, jsonRequestInit(method, { body, token, origin })),
    /**
     * Move the clock forward, faking it if it isn’t yet, and run the background jobs, as the
     * platform’s scheduler would then.
     * @param {number} ms Milliseconds to move forward.
     * @returns {Promise<number | null>} When the next job is due, if any.
     */
    advanceAndRunJobs: (ms) => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(Date.now() + ms);

      return memory.runJobs(env);
    },
  };
};

/**
 * Get the error code of a response.
 * @param {Response} response Response.
 * @returns {Promise<string>} Code.
 */
export const getCode = async (response) => (await response.json()).error?.code;

/**
 * Get what `/version` tells with the admin secret, which includes the setup state.
 * @param {SendRequest} send Function that sends a request.
 * @returns {Promise<any>} Response body.
 */
export const getVersionAsAdmin = async (send) =>
  (await send('GET', '/version', { token: ADMIN_SECRET })).json();

/**
 * Create the first admin and sign them in.
 * @param {SendRequest} send Function that sends a request.
 * @returns {Promise<string>} Session token.
 */
export const createAdmin = async (send) => {
  const prehash = 'a'.repeat(43);

  await send('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash },
    token: ADMIN_SECRET,
  });

  return (
    await (await send('POST', '/v1/auth/sign-in', { body: { username: 'admin', prehash } })).json()
  ).session_token;
};

/**
 * Create a user who has set their own password, and sign them in.
 * @param {SendRequest} send Function that sends a request.
 * @param {string} adminToken Admin’s session token.
 * @param {string} username Username.
 * @param {string} role Role.
 * @param {object} [options] Options.
 * @param {string} [options.name] Display name. The username by default.
 * @returns {Promise<{ id: string, token: string }>} User ID and session token.
 */
export const createUser = async (send, adminToken, username, role, { name = username } = {}) => {
  const temporary = 'b'.repeat(43);
  const created = await (
    await send('POST', '/v1/users', {
      body: { username, name, role, prehash: temporary },
      token: adminToken,
    })
  ).json();

  if (!created.user) {
    throw new Error(JSON.stringify(created));
  }

  const { user } = created;
  const signedIn = await (
    await send('POST', '/v1/auth/sign-in', { body: { username, prehash: temporary } })
  ).json();
  const changed = await (
    await send('POST', '/v1/auth/password', {
      body: { current_prehash: temporary, new_prehash: 'c'.repeat(43) },
      token: signedIn.session_token,
    })
  ).json();

  return { id: user.id, token: changed.session_token };
};

/**
 * Get the Git token of a session.
 * @param {SendRequest} send Function that sends a request.
 * @param {string} token Session token.
 * @returns {Promise<any>} Git token.
 */
export const getGitToken = async (send, token) =>
  (await (await send('GET', '/v1/auth/session', { token })).json()).git;
