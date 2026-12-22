import { Hono } from 'hono';
import { beforeEach, describe, expect, test, vi } from 'vitest';

import { ADMIN_SECRET, db, request, resetState } from '../test/helpers.js';
import { jsonRequestInit } from '../test/request.js';

import {
  assertStrongAdminSecret,
  getAdminSecretState,
  getAdminSecretStatus,
  getClientKey,
  isWeakAdminSecret,
  verifyAdminSecret,
} from './admin-secret.js';
import {
  clearDataKeyCache,
  createDataKey,
  getDataKeys,
  SITE_BOUND_VERSION,
} from './crypto/data-key.js';
import { getRandomBytes, toBase64Url } from './crypto/encoding.js';
import { useJsonErrors } from './http/errors.js';
import { addFirstDataKey } from './store/data-key.js';

/**
 * A secret long enough, but easy to guess.
 */
const WEAK_SECRET = 'a'.repeat(44);

const WEAK_SECRETS = [
  WEAK_SECRET,
  '12345678901234567890123456789012',
  'ab'.repeat(16),
  'correct horse battery staple correct horse',
  'Correct-Horse-Battery-Staple-Orange-42',
  `${'z'.repeat(20)}ABCDEFGHIJKLMNOPQRSTUVWX`,
  'Xq7!'.repeat(9),
];

/**
 * Send the right admin secret to an app that only verifies it, with the given secret configured.
 * @param {string} secret Configured secret, sent too.
 * @returns {Promise<Response>} Response.
 */
const verify = async (secret) => {
  const app = new Hono();

  useJsonErrors(app);
  app.get('/', async (c) => {
    c.set(/** @type {never} */ ('db'), /** @type {never} */ (db));
    // Limits that let everything through
    const rateLimits = {
      consume: async () => ({ allowed: true, retryAfter: 0 }),
      refund: async () => {},
    };

    await verifyAdminSecret(/** @type {any} */ (c), /** @type {any} */ ({ rateLimits }));

    return c.json({});
  });

  return app.request(
    '/',
    { headers: { Authorization: `Bearer ${secret}` } },
    {
      ADMIN_SECRET: secret,
    },
  );
};

describe('getAdminSecretStatus()', () => {
  test('reports a missing secret', () => {
    expect(getAdminSecretStatus(undefined)).toBe('missing');
    expect(getAdminSecretStatus('')).toBe('missing');
  });

  test('reports a short secret', () => {
    expect(getAdminSecretStatus('a'.repeat(31))).toBe('too_short');
  });

  test('accepts a secret of 32 characters or more, weak or not, as it can be used', () => {
    expect(getAdminSecretStatus('a'.repeat(32))).toBe('ok');
    expect(getAdminSecretStatus('a'.repeat(44))).toBe('ok');
  });
});

describe('isWeakAdminSecret()', () => {
  test('rejects secrets that don’t look random', () => {
    WEAK_SECRETS.forEach((secret) => {
      expect(isWeakAdminSecret(secret), secret).toBe(true);
      expect(getAdminSecretState(secret)).toBe('weak');
      expect(() => assertStrongAdminSecret(secret)).toThrow('doesn’t look random');
    });
  });

  test('accepts the output of `openssl rand`, UUIDs and random passwords', () => {
    const secrets = Array.from({ length: 10_000 }, () => [
      btoa(String.fromCharCode(...getRandomBytes(32))),
      [...getRandomBytes(32)].map((byte) => byte.toString(16).padStart(2, '0')).join(''),
    ]).flat();

    expect(secrets.filter(isWeakAdminSecret)).toEqual([]);
    expect(isWeakAdminSecret(`${crypto.randomUUID()}${crypto.randomUUID()}`)).toBe(false);
    expect(isWeakAdminSecret(toBase64Url(getRandomBytes(24)))).toBe(false);
    expect(isWeakAdminSecret('k9#Vq!2mZ@xL7$pR4&wN8*cT5^bH3(dF')).toBe(false);
    expect(() => assertStrongAdminSecret(secrets[0])).not.toThrow();
  });
});

describe('getAdminSecretState()', () => {
  test('tells the states apart', () => {
    expect(getAdminSecretState(undefined)).toBe('missing');
    expect(getAdminSecretState('a')).toBe('too_short');
    expect(getAdminSecretState(toBase64Url(getRandomBytes(32)))).toBe('ok');
  });
});

describe('verifyAdminSecret() with a weak secret', () => {
  beforeEach(async () => {
    await resetState();
  });

  test('refuses it on a new site, without creating a data key', async () => {
    const response = await verify(WEAK_SECRET);

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'admin_secret_weak' },
    });
    expect(await db.all('SELECT version FROM data_key')).toEqual([]);
  });

  test('accepts it on a site whose data key is wrapped with it', async () => {
    // As set up before weak secrets were refused
    const { wrapped } = await createDataKey(db, WEAK_SECRET, SITE_BOUND_VERSION);

    await addFirstDataKey(db, { version: SITE_BOUND_VERSION, wrapped });

    expect((await verify(WEAK_SECRET)).status).toBe(200);
  });

  test('refuses it as the new secret of a site, to re-wrap or re-key with', async () => {
    await getDataKeys(db, toBase64Url(getRandomBytes(32)));
    clearDataKeyCache();

    expect((await verify(WEAK_SECRET)).status).toBe(503);
  });
});

describe('rate limits on wrong secrets', () => {
  beforeEach(async () => {
    await resetState();
  });

  /**
   * Ask for the setup status.
   * @param {string} secret Secret.
   * @param {string} ip Client IP address.
   * @returns {Promise<number>} Status code.
   */
  const getStatus = async (secret, ip) =>
    (await request('/v1/setup/status', jsonRequestInit('GET', { token: secret, ip }))).status;

  /**
   * Send wrong secrets from a client, up to its limit.
   * @param {string} ip Client IP address.
   * @returns {Promise<number[]>} Status codes.
   */
  const exhaust = (ip) => Promise.all(Array.from({ length: 10 }, () => getStatus('nope', ip)));

  test('refuse even the right secret from a client that used up its own, not from others', async () => {
    await exhaust('192.0.2.1');

    // The same answer whether the secret is right or not
    expect(await getStatus('nope', '192.0.2.1')).toBe(429);
    expect(await getStatus(ADMIN_SECRET, '192.0.2.1')).toBe(429);
    expect(await getStatus(ADMIN_SECRET, '192.0.2.2')).toBe(200);
  });

  test('accept the right secret again once the client’s window ends', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });

    try {
      await exhaust('192.0.2.1');
      vi.setSystemTime(Date.now() + 10 * 60 * 1000 + 1);

      expect(await getStatus(ADMIN_SECRET, '192.0.2.1')).toBe(200);
    } finally {
      vi.useRealTimers();
    }
  });

  test('don’t stop the right secret once every client together is limited', async () => {
    const statuses = await Promise.all([1, 2, 3, 4, 5].map((host) => exhaust(`192.0.2.${host}`)));

    expect(statuses.flat().filter((status) => status === 401)).toHaveLength(50);
    expect(await getStatus('nope', '192.0.2.100')).toBe(429);
    expect(await getStatus(ADMIN_SECRET, '192.0.2.100')).toBe(200);
  });

  test('count a client’s wrong secrets while every client together is limited', async () => {
    await Promise.all([1, 2, 3, 4, 5].map((host) => exhaust(`192.0.2.${host}`)));
    await exhaust('192.0.2.100');

    expect(await getStatus(ADMIN_SECRET, '192.0.2.100')).toBe(429);
  });

  test('aren’t used up by the right secret', async () => {
    for (let index = 0; index < 12; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      expect(await getStatus(ADMIN_SECRET, '192.0.2.2')).toBe(200);
    }

    expect(await getStatus('nope', '192.0.2.2')).toBe(401);
  });
});

describe('getClientKey()', () => {
  test('uses an IPv4 address as is', () => {
    expect(getClientKey('203.0.113.7')).toBe('203.0.113.7');
  });

  test('groups IPv6 addresses by their /64 prefix', () => {
    expect(getClientKey('2001:db8:1:2:3:4:5:6')).toBe('2001:0db8:0001:0002::/64');
    expect(getClientKey('2001:DB8:1:2::abcd')).toBe('2001:0db8:0001:0002::/64');
    expect(getClientKey('2001:db8::1')).toBe('2001:0db8:0000:0000::/64');
    expect(getClientKey('::1')).toBe('0000:0000:0000:0000::/64');
  });

  test('handles a missing address', () => {
    expect(getClientKey(undefined)).toBe('unknown');
  });
});
