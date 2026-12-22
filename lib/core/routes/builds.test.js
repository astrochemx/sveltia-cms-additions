import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { installFakeFetch } from '../../test/fake-fetch.js';
import {
  ADMIN_SECRET,
  createPrehash,
  db,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import {
  BUILD_RETRY_WINDOW,
  DEPLOY_HOOK_TIMEOUT,
  MAX_BUILD_LEAD_TIME,
  MAX_BUILDS,
  MAX_BUILDS_PER_REQUEST,
  runScheduledBuilds,
} from '../builds.js';
import { clearDataKeyCache } from '../crypto/data-key.js';
import { listBuildRows, putBuildRows } from '../store/builds.js';
import { getJobRow, putJobRow } from '../store/jobs.js';

const ORIGIN = 'https://cms.example';
const HOOK_ORIGIN = 'https://hooks.example';

/** @type {string} */
let adminToken;
/** @type {string[]} */
let hookCalls;
/** @type {number} */
let hookStatus;
/** @type {() => void} */
let restore;

/**
 * Send a request as a user.
 * @param {string} token Session token.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {Record<string, any>} [body] Body.
 * @returns {Promise<Response>} Response.
 */
const send = (token, method, path, body) =>
  requestJson(method, path, { body, token, origin: ORIGIN });

/**
 * Get an ISO 8601 time some minutes from now.
 * @param {number} minutes Minutes.
 * @returns {string} Time.
 */
const inMinutes = (minutes) => new Date(Date.now() + minutes * 60 * 1000).toISOString();

/**
 * Run the rebuilds as the jobs would.
 * @returns {Promise<number | null>} When the next one is due.
 */
const runBuilds = () => runScheduledBuilds({ db, adminSecret: ADMIN_SECRET });

/**
 * Let the given number of minutes pass.
 * @param {number} minutes Minutes.
 */
const advance = (minutes) => {
  vi.setSystemTime(Date.now() + minutes * 60 * 1000);
};

beforeEach(async () => {
  await resetState();

  const prehash = createPrehash();

  await requestJson('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: ORIGIN,
  });
  adminToken = await signIn('admin', prehash);
  await send(adminToken, 'PUT', '/v1/settings/credentials', {
    api_keys: {},
    deploy_hook: { url: `${HOOK_ORIGIN}/build`, auth_header: 'Bearer secret' },
  });

  hookCalls = [];
  hookStatus = 200;
  restore = installFakeFetch({
    intercepts: [HOOK_ORIGIN],
    received: [],
    handle: (request) => {
      hookCalls.push(`${request.method} ${request.headers.get('authorization')}`);

      return new Response(null, { status: hookStatus });
    },
  });
});

afterEach(() => {
  restore();
  vi.useRealTimers();
});

describe('scheduled rebuilds', () => {
  test('are listed in the features', async () => {
    const { features } = await (await requestJson('GET', '/version')).json();

    expect(features).toContain('builds');
  });

  test('are scheduled, moved, listed and canceled', async () => {
    const at = inMinutes(60);

    const response = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [
        { key: 'posts/a@main', build_at: inMinutes(30) },
        { key: 'posts/b@main', build_at: at },
        // The last change of an entry wins
        { key: 'posts/a@main', build_at: at },
      ],
    });

    expect(await response.json()).toEqual({ updated: 3 });

    const { builds } = await (await send(adminToken, 'GET', '/v1/builds')).json();

    expect(builds).toEqual([
      { key: 'posts/a@main', build_at: at },
      { key: 'posts/b@main', build_at: at },
    ]);

    // Says whether there’s a deploy hook to call
    expect((await (await send(adminToken, 'GET', '/v1/builds')).json()).deploy_hook).toBe(true);
    await send(adminToken, 'PUT', '/v1/settings/credentials', { api_keys: {}, deploy_hook: null });
    expect((await (await send(adminToken, 'GET', '/v1/builds')).json()).deploy_hook).toBe(false);

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: null }],
    });

    expect((await listBuildRows(db)).map(({ entry_key: key }) => key)).toEqual(['posts/b@main']);
  });

  test.each([
    [{}, 'no list'],
    [{ builds: [{ key: '', build_at: null }] }, 'no key'],
    [{ builds: [null] }, 'no object'],
    [{ builds: [{ key: 'posts/a', build_at: '2020-01-01T00:00:00Z' }] }, 'a past time'],
    [{ builds: [{ key: 'posts/a', build_at: 'tomorrow' }] }, 'no time'],
    [{ builds: [{ key: 'posts/a', build_at: inMinutes(60).replace('Z', '') }] }, 'no timezone'],
    [
      {
        builds: [
          {
            key: 'posts/a',
            build_at: new Date(Date.now() + MAX_BUILD_LEAD_TIME + 60 * 1000).toISOString(),
          },
        ],
      },
      'a time too far away',
    ],
    [
      {
        builds: Array.from({ length: MAX_BUILDS_PER_REQUEST + 1 }, (_, index) => ({
          key: `posts/${index}`,
          build_at: null,
        })),
      },
      'too many',
    ],
  ])('refuses %o (%s)', async (body) => {
    const response = await send(adminToken, 'PATCH', '/v1/builds', body);

    expect(response.status).toBe(400);
    expect((await response.json()).error.code).toBe('invalid_build');
  });

  test('take a time that has just passed as now', async () => {
    const response = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(-2) }],
    });

    expect(response.status).toBe(200);

    const [row] = await listBuildRows(db);

    expect(row.build_at).toBeGreaterThan(Date.now() - 60 * 1000);
    expect(row.build_at).toBeLessThanOrEqual(Date.now());
  });

  test('can’t be changed by a viewer', async () => {
    const temporary = createPrehash();

    await send(adminToken, 'POST', '/v1/users', {
      username: 'vicky',
      name: 'Vicky',
      role: 'viewer',
      prehash: temporary,
    });

    const changed = await requestJson('POST', '/v1/auth/password', {
      body: { current_prehash: temporary, new_prehash: createPrehash() },
      token: await signIn('vicky', temporary),
    });

    const { session_token: token } = await changed.json();

    expect((await send(token, 'GET', '/v1/builds')).status).toBe(200);
    expect((await send(token, 'PATCH', '/v1/builds', { builds: [] })).status).toBe(403);
  });

  test('call the deploy hook once for all those due, then wait for the next', async () => {
    const first = inMinutes(10);
    const later = inMinutes(120);

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [
        { key: 'posts/a@main', build_at: first },
        { key: 'posts/b@main', build_at: inMinutes(20) },
        { key: 'posts/c@main', build_at: later },
      ],
    });

    vi.useFakeTimers({ now: Date.now(), toFake: ['Date'] });
    expect(await runBuilds()).toBe(Date.parse(first));
    expect(hookCalls).toEqual([]);

    advance(30);

    expect(await runBuilds()).toBe(Date.parse(later));
    expect(hookCalls).toEqual(['POST Bearer secret']);
    expect((await listBuildRows(db)).map(({ entry_key: key }) => key)).toEqual(['posts/c@main']);
  });

  test('try the deploy hook again while it fails, for up to an hour', async () => {
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });

    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    hookStatus = 503;

    const retryAt = /** @type {number} */ (await runBuilds());

    expect(retryAt).toBeGreaterThan(Date.now());
    expect(await getJobRow(db, 'build_retry')).toMatchObject({ attempts: 1 });

    // Not called again before the retry is due
    expect(await runBuilds()).toBe(retryAt);
    expect(hookCalls).toHaveLength(1);

    hookStatus = 200;
    vi.setSystemTime(retryAt);
    expect(await runBuilds()).toBeNull();
    expect(hookCalls).toHaveLength(2);
    expect(await listBuildRows(db)).toEqual([]);
    expect(await getJobRow(db, 'build_retry')).toBeUndefined();
  });

  test('don’t hold a rebuild that comes due meanwhile until the retry', async () => {
    const second = inMinutes(12);

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [
        { key: 'posts/a@main', build_at: inMinutes(10) },
        { key: 'posts/b@main', build_at: second },
      ],
    });

    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    hookStatus = 503;

    // Woken for the next rebuild, before the retry
    expect(await runBuilds()).toBe(Date.parse(second));
    expect(hookCalls).toHaveLength(1);

    hookStatus = 200;
    vi.setSystemTime(Date.parse(second));
    await runBuilds();

    expect(hookCalls).toHaveLength(2);
    expect(await listBuildRows(db)).toEqual([]);
  });

  test('try a moved rebuild afresh', async () => {
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    hookStatus = 503;
    await runBuilds();

    expect((await listBuildRows(db))[0].failed_at).toBe(Date.now());

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(30) }],
    });

    expect((await listBuildRows(db))[0].failed_at).toBeNull();
  });

  test('give up an hour after their time', async () => {
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });

    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000 + BUILD_RETRY_WINDOW, toFake: ['Date'] });
    hookStatus = 503;

    expect(await runBuilds()).toBeNull();
    expect(await listBuildRows(db)).toEqual([]);
  });

  test('keep trying one that came due lately when an older one is given up on', async () => {
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [
        { key: 'posts/old@main', build_at: inMinutes(10) },
        { key: 'posts/new@main', build_at: inMinutes(70) },
      ],
    });
    vi.useFakeTimers({ now: Date.now() + 75 * 60 * 1000, toFake: ['Date'] });
    hookStatus = 503;

    expect(await runBuilds()).toBeGreaterThan(Date.now());
    expect((await listBuildRows(db)).map(({ entry_key: key }) => key)).toEqual(['posts/new@main']);
  });

  test('are dropped without a deploy hook', async () => {
    await send(adminToken, 'PUT', '/v1/settings/credentials', { api_keys: {}, deploy_hook: null });
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });

    expect(await runBuilds()).toBeNull();
    expect(hookCalls).toEqual([]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });

  test('can be changed as many at once as the API allows', async () => {
    const at = inMinutes(60);
    const keys = Array.from(
      { length: MAX_BUILDS_PER_REQUEST },
      (_, index) => `posts/${index}@main`,
    );

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: keys.map((key) => ({ key, build_at: at })),
    });
    expect(await listBuildRows(db)).toHaveLength(MAX_BUILDS_PER_REQUEST);

    const response = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: keys.map((key) => ({ key, build_at: null })),
    });

    expect(response.status).toBe(200);
    expect(await listBuildRows(db)).toEqual([]);
  });

  test('can be moved when at the most there can be, but not added to', async () => {
    const buildAt = Date.now() + 60 * 60 * 1000;

    await putBuildRows(
      db,
      Array.from({ length: MAX_BUILDS }, (_, index) => ({
        entry_key: `posts/${index}@main`,
        build_at: buildAt,
        updated_at: Date.now(),
      })),
    );

    const moved = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/0@main', build_at: inMinutes(90) }],
    });

    expect(moved.status).toBe(200);

    const added = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/new@main', build_at: inMinutes(90) }],
    });

    expect(added.status).toBe(409);
    expect((await added.json()).error.code).toBe('too_many_builds');
  });

  test('give up on a deploy hook that doesn’t answer in time', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');

    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    await runBuilds();

    expect(timeout).toHaveBeenCalledWith(DEPLOY_HOOK_TIMEOUT);
    timeout.mockRestore();
  });

  test('forget a retry once there’s nothing left to rebuild', async () => {
    await putJobRow(db, { name: 'build_retry', due_at: Date.now() - 1000, attempts: 2 });

    expect(await runBuilds()).toBeNull();
    expect(await getJobRow(db, 'build_retry')).toBeUndefined();
  });

  test('wait for the data key rather than drop the rebuilds', async () => {
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });
    clearDataKeyCache(db);

    const retryAt = await runScheduledBuilds({
      db,
      adminSecret: 'another-secret-0123456789abcdefghijklmnopqrstuvwxyz',
    });

    expect(retryAt).toBeGreaterThan(Date.now());
    expect(hookCalls).toEqual([]);
    expect(await listBuildRows(db)).toHaveLength(1);
  });

  test('takes the most changes at once, with long entry keys', async () => {
    const response = await send(adminToken, 'PATCH', '/v1/builds', {
      builds: Array.from({ length: MAX_BUILDS_PER_REQUEST }, (_, index) => ({
        key: `posts/${index}-${'a'.repeat(400)}@main`,
        build_at: inMinutes(10),
      })),
    });

    expect(response.status).toBe(200);
  });

  test('treat a deploy hook that can’t be reached as failing', async () => {
    restore();
    restore = installFakeFetch({
      intercepts: [HOOK_ORIGIN],
      received: [],
      handle: () => Promise.reject(new TypeError('Network error')),
    });
    await send(adminToken, 'PATCH', '/v1/builds', {
      builds: [{ key: 'posts/a@main', build_at: inMinutes(10) }],
    });
    vi.useFakeTimers({ now: Date.now() + 11 * 60 * 1000, toFake: ['Date'] });

    expect(await runBuilds()).toBeGreaterThan(Date.now());
    expect(await listBuildRows(db)).toHaveLength(1);
  });
});
