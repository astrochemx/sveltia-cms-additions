import { beforeEach, describe, expect, test } from 'vitest';

import { github } from '../../git/github/index.js';
import { installFakeGitHub } from '../../test/fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createAdmin,
  db,
  getKeys,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import { createApp } from '../app.js';
import { getCredentials, setCredentials } from '../credentials.js';
import { clearDataKeyCache, createDataKey, SITE_BOUND_VERSION } from '../crypto/data-key.js';
import { addFirstDataKey } from '../store/data-key.js';
import { countPendingRevocations } from '../store/tokens.js';

const CREDENTIALS = { api_keys: { deepl: 'abc:fx' }, deploy_hook: null };

/**
 * A secret long enough, but easy to guess.
 */
const WEAK_SECRET = 'a'.repeat(44);

/**
 * The app on the test database, which each request can configure with another admin secret.
 */
const app = createApp(
  /** @type {any} */ ({
    name: 'test',
    /**
     * Use the same database as the other requests.
     * @returns {Promise<any>} Databases.
     */
    resolveTenant: async () => ({ db }),
    // Limits that let everything through
    rateLimits: {
      consume: async () => ({ allowed: true, retryAfter: 0 }),
      refund: async () => {},
    },
  }),
  { gitProviders: [github] },
);

/**
 * Send a request to an app configured with the given admin secret.
 * @param {string} secret Configured secret.
 * @param {string} path Path.
 * @param {object} [options] Options.
 * @param {string} [options.token] Secret sent with the request, if any.
 * @param {Record<string, any>} [options.body] Body of a `POST` request.
 * @returns {Promise<Response>} Response.
 */
const requestWithSecret = async (secret, path, { token, body } = {}) =>
  app.request(
    `https://additions.example${path}`,
    {
      method: body ? 'POST' : 'GET',
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    },
    { ADMIN_SECRET: secret },
  );

/**
 * Ask for the data key to be rotated.
 * @param {string} [token] Admin secret, or whatever stands in for it.
 * @returns {Promise<Response>} Response.
 */
const rotate = (token) =>
  requestJson('POST', '/v1/setup/secret', { body: { rotate: true }, token });

/**
 * Read the stored data key.
 * @returns {Promise<any>} Row.
 */
const getDataKey = () => db.first('SELECT version, wrapped FROM data_key');

beforeEach(resetState);

describe('POST /v1/setup/secret with `rotate`', () => {
  test('replaces the data key, ends the sessions and keeps the rest', async () => {
    const { prehash, user } = await createAdmin();
    const token = await signIn('admin', prehash);

    await setCredentials(db, await getKeys(), CREDENTIALS, { actorId: user.id });
    expect((await requestJson('GET', '/v1/users', { token })).status).toBe(200);

    const before = await getDataKey();
    const response = await rotate(ADMIN_SECRET);

    expect(response.status).toBe(200);

    const result = await response.json();

    expect(result).toEqual({
      data_key: 'ok',
      version: before.version + 1,
      rotated: { setting: 1 },
      discarded: {},
    });
    expect((await getDataKey()).wrapped).not.toBe(before.wrapped);
    expect((await requestJson('GET', '/v1/users', { token })).status).toBe(401);
    // What the test reads with has a cache of its own
    clearDataKeyCache();
    await expect(getCredentials(db, await getKeys())).resolves.toEqual(CREDENTIALS);
    // The password still works, and so does the new session
    expect(
      (await requestJson('GET', '/v1/users', { token: await signIn('admin', prehash) })).status,
    ).toBe(200);

    const event = await db.first("SELECT meta FROM audit_log WHERE action = 'data_key.rotate'");

    expect(JSON.parse(event.meta)).toEqual({
      version: result.version,
      rotated: { setting: 1 },
      discarded: {},
    });
  });

  test.each([
    ['right away', false, 0],
    ['by a retry while GitHub fails', true, 1],
  ])('revokes the Git tokens handed out, %s', async (_name, fails, pending) => {
    const fake = await installFakeGitHub();

    try {
      const { prehash } = await createAdmin();

      await configureGitHubApp(fake);

      const token = await signIn('admin', prehash);
      const { git } = await (await requestJson('GET', '/v1/auth/session', { token })).json();

      fake.state.revocationFails = fails;

      expect((await rotate(ADMIN_SECRET)).status).toBe(200);
      expect(fake.state.revoked.has(git.token)).toBe(!fails);
      clearDataKeyCache();
      await expect(countPendingRevocations(db)).resolves.toBe(pending);
      await expect(
        db.all('SELECT id FROM issued_token WHERE revoke_requested_at IS NOT NULL'),
      ).resolves.toHaveLength(1);
      // The retry is scheduled while any is left
      await expect(
        db.all("SELECT name FROM scheduled_job WHERE name = 'token_revocation'"),
      ).resolves.toHaveLength(pending);
    } finally {
      fake.restore();
    }
  });

  test.each([undefined, 'wrong-secret'])(
    'is refused without the admin secret (%s)',
    async (token) => {
      await createAdmin();

      const before = await getDataKey();

      expect((await rotate(token)).status).toBe(401);
      await expect(getDataKey()).resolves.toEqual(before);
    },
  );
});

describe('with a weak admin secret', () => {
  /**
   * Replace the data key with one wrapped with the weak secret, as on a site set up before such
   * secrets were refused.
   */
  const useWeakDataKey = async () => {
    const { wrapped } = await createDataKey(db, WEAK_SECRET, SITE_BOUND_VERSION);

    await db.run('DELETE FROM data_key');
    await addFirstDataKey(db, { version: SITE_BOUND_VERSION, wrapped });
    clearDataKeyCache();
  };

  test('creates no data key on a new site, until the secret is replaced', async () => {
    await db.run('DELETE FROM data_key');
    clearDataKeyCache();

    // An anonymous request creates the data key on first use
    expect((await requestWithSecret(WEAK_SECRET, '/version')).status).toBe(200);
    await expect(getDataKey()).resolves.toBeFalsy();

    const response = await requestWithSecret(WEAK_SECRET, '/v1/setup/status', {
      token: WEAK_SECRET,
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'admin_secret_weak' },
    });
    await expect(getDataKey()).resolves.toBeFalsy();

    const status = await requestWithSecret(ADMIN_SECRET, '/v1/setup/status', {
      token: ADMIN_SECRET,
    });

    await expect(status.json()).resolves.toMatchObject({ data_key: 'ok', admin_secret: 'ok' });
    await expect(getDataKey()).resolves.toBeTruthy();
  });

  test('is reported on a site set up with it', async () => {
    await useWeakDataKey();

    const version = await requestWithSecret(WEAK_SECRET, '/version', { token: WEAK_SECRET });

    await expect(version.json()).resolves.toMatchObject({
      setup: { admin_secret: 'weak', data_key: 'ok' },
    });

    const status = await requestWithSecret(WEAK_SECRET, '/v1/setup/status', {
      token: WEAK_SECRET,
    });

    await expect(status.json()).resolves.toMatchObject({ admin_secret: 'weak', data_key: 'ok' });
  });

  test('can’t be used to rotate the data key, even if it unlocks the current one', async () => {
    await useWeakDataKey();

    const before = await getDataKey();
    const response = await requestWithSecret(WEAK_SECRET, '/v1/setup/secret', {
      token: WEAK_SECRET,
      body: { rotate: true },
    });

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'admin_secret_weak' },
    });
    await expect(getDataKey()).resolves.toEqual(before);
  });
});
