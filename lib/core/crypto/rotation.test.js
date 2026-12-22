import { beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { migrations } from '../../../migrations/index.js';
import { getTestDatabase } from '../../test/helpers.js';
import { issueCode, redeemCode } from '../auth/flows.js';
import { migrate } from '../db/migrate.js';
import { findUsableIssuedToken, getAad as getTokenAad, sealIssuedToken } from '../issued-tokens.js';
import { getRefreshTokenAad } from '../provider-accounts.js';
import { getSecretSetting, getAad as getSettingAad, setSecretSetting } from '../settings.js';
import { replaceProviderAccount, updateRefreshToken } from '../store/provider-accounts.js';
import { insertToken } from '../store/tokens.js';

import {
  clearDataKeyCache,
  decryptValue,
  encryptValue,
  getDataKeys,
  rekeyDataKey,
  rewrapDataKey,
  SITE_BOUND_VERSION,
} from './data-key.js';
import { toBase64Url, toUtf8 } from './encoding.js';
import { rotateDataKey } from './rotation.js';

const db = getTestDatabase('rotation');
const otherDb = getTestDatabase('rotation-other');
const SECRET = 'first-secret-0123456789abcdefghijklmnop';
const NEW_SECRET = 'second-secret-0123456789abcdefghijklmno';
const VERIFIER = 'v'.repeat(43);
const REDIRECT_URI = 'https://cms.example/admin/';
const LINK = { externalId: '7', login: 'ada', tokens: { accessToken: 'link-token' } };

/**
 * Tables the tests write to.
 */
const TABLES = [
  'data_key',
  'setting',
  'issued_token',
  'provider_account',
  'auth_code',
  'session',
  'user',
];

/**
 * Get the keys, failing the test if the data key is locked.
 * @param {typeof db} database Database.
 * @param {string} [secret] Admin secret.
 * @returns {Promise<import('../../types.js').DataKeys>} Keys.
 */
const getKeys = async (database, secret = SECRET) => {
  const state = await getDataKeys(database, secret);

  if (state.status !== 'ok') {
    throw new Error('The data key is locked.');
  }

  return state.keys;
};

/**
 * Store one value of every kind that’s encrypted, and a session.
 * @param {typeof db} database Database.
 * @returns {Promise<{ code: string }>} One-time code of the pending link.
 */
const seed = async (database) => {
  const keys = await getKeys(database);
  const date = new Date().toISOString();

  await database.run(
    'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) ' +
      "VALUES ('u1', 'Ada', 'ada@example.com', 0, ?, ?)",
    [date, date],
  );
  await database.run(
    'INSERT INTO session (id, expiresAt, token, createdAt, updatedAt, userId) ' +
      "VALUES ('s1', ?, 'session-token', ?, ?, 'u1')",
    [date, date, date],
  );
  await setSecretSetting(database, keys, 'credentials', 'setting secret');
  await insertToken(database, {
    id: 't1',
    user_id: 'u1',
    session_id: 's1',
    kind: 'installation',
    role: 'editor',
    ...(await sealIssuedToken(keys, 't1', 'issued secret')),
    issued_at: Date.now(),
    expires_at: Date.now() + 60 * 60 * 1000,
  });

  // GitHub’s refresh tokens have an AAD of their own
  await Promise.all(
    ['github', 'gitea'].map(async (provider) => {
      await replaceProviderAccount(database, {
        userId: 'u1',
        provider,
        externalId: '7',
        login: 'ada',
      });
      await updateRefreshToken(database, provider, 'u1', {
        ciphertext: await encryptValue(
          keys,
          `${provider} refresh secret`,
          getRefreshTokenAad(provider, 'u1'),
        ),
        expiresAt: Date.now() + 60 * 60 * 1000,
      });
    }),
  );

  const code = await issueCode(database, {
    userId: 'u1',
    codeChallenge: toBase64Url(await crypto.subtle.digest('SHA-256', toUtf8(VERIFIER))),
    redirectUri: REDIRECT_URI,
    pending: { keys, link: LINK },
  });

  return { code };
};

/**
 * Read every value that {@link seed} stored, as the service does, except for the pending link.
 * @param {typeof db} database Database.
 * @param {string} [secret] Admin secret.
 * @returns {Promise<any>} Values.
 */
const readBack = async (database, secret = SECRET) => {
  clearDataKeyCache();

  const keys = await getKeys(database, secret);
  const refreshTokens = await database.all(
    'SELECT provider, refresh_token_ciphertext AS c FROM provider_account ORDER BY provider',
  );

  return {
    setting: await getSecretSetting(database, keys, 'credentials'),
    issued: (await findUsableIssuedToken(database, keys, { sessionId: 's1', role: 'editor' }))
      ?.token,
    refresh: await Promise.all(
      refreshTokens.map(({ provider, c }) =>
        decryptValue(keys, c, getRefreshTokenAad(provider, 'u1')),
      ),
    ),
  };
};

const EXPECTED = {
  setting: 'setting secret',
  issued: 'issued secret',
  refresh: ['gitea refresh secret', 'github refresh secret'],
};

/**
 * Read everything stored: the data key, the ciphertexts and the sessions.
 * @param {typeof db} database Database.
 * @returns {Promise<Record<string, any[]>>} Rows.
 */
const dump = async (database) =>
  Object.fromEntries(
    await Promise.all(
      [
        ['data_key', 'SELECT version, wrapped FROM data_key'],
        ['setting', 'SELECT key, ciphertext FROM setting WHERE ciphertext IS NOT NULL'],
        ['issued_token', 'SELECT id, token_ciphertext FROM issued_token'],
        [
          'provider_account',
          'SELECT provider, refresh_token_ciphertext FROM provider_account ORDER BY provider',
        ],
        ['auth_code', 'SELECT code_hash, link_ciphertext FROM auth_code'],
        ['session', 'SELECT id FROM session'],
        ['staged', 'SELECT * FROM data_key_rotation_value'],
      ].map(async ([name, sql]) => [name, await database.all(sql)]),
    ),
  );

/**
 * Store a data key and a secret setting in the format used before AADs named the site, written
 * with Web Crypto rather than the module under test.
 * @param {typeof db} database Database.
 * @param {number} version Version of the key.
 * @returns {Promise<void>}
 */
const seedOldFormat = async (database, version) => {
  const dataKey = crypto.getRandomValues(new Uint8Array(32));
  const salt = toUtf8('sveltia-cms-additions');

  /**
   * Derive an AES-GCM key.
   * @param {Uint8Array} material Key material.
   * @param {string} info Purpose.
   * @returns {Promise<CryptoKey>} Key.
   */
  const derive = async (material, info) =>
    crypto.subtle.deriveKey(
      { name: 'HKDF', hash: 'SHA-256', salt, info: toUtf8(info) },
      await crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey']),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt'],
    );

  /**
   * Encrypt bytes.
   * @param {CryptoKey} key Key.
   * @param {Uint8Array} plaintext Bytes.
   * @param {string} aad AAD.
   * @returns {Promise<string>} `<iv>.<ciphertext>`.
   */
  const seal = async (key, plaintext, aad) => {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ciphertext = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: toUtf8(aad) },
      key,
      plaintext,
    );

    return `${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;
  };

  const wrapped = await seal(
    await derive(toUtf8(SECRET), 'data key wrapping v1'),
    dataKey,
    `data_key:wrapped:${version}`,
  );

  const value = await seal(
    await derive(dataKey, 'value encryption v1'),
    toUtf8('old secret'),
    'setting:ciphertext:credentials',
  );

  await database.run(
    'INSERT INTO data_key (id, version, wrapped, created_at, updated_at) VALUES (1, ?, ?, 0, 0)',
    [version, wrapped],
  );
  await database.run(
    "INSERT INTO setting (key, ciphertext, updated_at) VALUES ('credentials', ?, 0)",
    [`${version}.${value}`],
  );
};

beforeAll(async () => {
  await migrate(db, migrations);
  await migrate(otherDb, migrations);
});

beforeEach(async () => {
  await Promise.all(
    [db, otherDb].map(async (database) => {
      await database.run('DROP TRIGGER IF EXISTS test_interference');
      await database.batch(TABLES.map((table) => ({ sql: `DELETE FROM "${table}"` })));
    }),
  );
  clearDataKeyCache();
});

describe('rotateDataKey()', () => {
  test('re-encrypts every value with a new key, keeping them readable', async () => {
    const { code } = await seed(db);
    const before = await dump(db);
    const oldKeys = await getKeys(db);

    await expect(rotateDataKey(db, SECRET)).resolves.toEqual({
      version: SITE_BOUND_VERSION + 1,
      rotated: { setting: 1, issued_token: 1, provider_account: 2, auth_code: 1 },
      discarded: {},
    });

    const after = await dump(db);
    const keys = await getKeys(db);

    expect(after.data_key[0].wrapped).not.toBe(before.data_key[0].wrapped);
    expect(keys.signingSecret).not.toBe(oldKeys.signingSecret);
    expect(after.session).toEqual([]);
    expect(after.staged).toEqual([]);
    ['setting', 'issued_token', 'provider_account', 'auth_code'].forEach((table) => {
      expect(after[table]).toHaveLength(before[table].length);
      after[table].forEach((row, index) => {
        expect(row).not.toEqual(before[table][index]);
      });
    });
    await expect(readBack(db)).resolves.toEqual(EXPECTED);
    await expect(
      redeemCode(db, { code, code_verifier: VERIFIER, redirect_uri: REDIRECT_URI }, () =>
        getKeys(db),
      ),
    ).resolves.toEqual({ userId: 'u1', link: LINK });
  });

  test('leaves nothing the old key can decrypt', async () => {
    await seed(db);

    const oldKeys = await getKeys(db);

    await rotateDataKey(db, SECRET);

    const rows = await dump(db);
    const values = [
      [rows.setting[0].ciphertext, getSettingAad('credentials')],
      [rows.issued_token[0].token_ciphertext, getTokenAad('t1')],
      [rows.provider_account[0].refresh_token_ciphertext, getRefreshTokenAad('gitea', 'u1')],
      [rows.provider_account[1].refresh_token_ciphertext, getRefreshTokenAad('github', 'u1')],
      [
        rows.auth_code[0].link_ciphertext,
        `auth_code:link_ciphertext:${rows.auth_code[0].code_hash}`,
      ],
    ];

    await Promise.all(
      values.map(async ([value, aad]) => {
        // Also with the version relabelled, so it’s the key that fails rather than the label
        const relabelled = value.replace(/^\d+/, String(oldKeys.version));

        await expect(decryptValue(oldKeys, value, aad)).resolves.toBeNull();
        await expect(decryptValue(oldKeys, relabelled, aad)).resolves.toBeNull();
      }),
    );
  });

  test('discards what the current key can’t decrypt', async () => {
    await seed(db);
    await db.run("UPDATE setting SET ciphertext = '1000.AAAA.AAAA' WHERE key = 'credentials'");
    await db.run("UPDATE issued_token SET token_ciphertext = 'garbage'");
    await db.run(
      "UPDATE provider_account SET refresh_token_ciphertext = 'x' WHERE provider = 'gitea'",
    );
    await db.run("UPDATE auth_code SET link_ciphertext = 'x'");

    await expect(rotateDataKey(db, SECRET)).resolves.toMatchObject({
      rotated: { provider_account: 1 },
      discarded: { setting: 1, issued_token: 1, provider_account: 1, auth_code: 1 },
    });

    const rows = await dump(db);

    expect(rows.setting).toEqual([]);
    expect(rows.issued_token).toEqual([]);
    expect(rows.auth_code).toEqual([]);
    expect(rows.provider_account[0]).toEqual({
      provider: 'gitea',
      refresh_token_ciphertext: null,
    });
  });

  test('changes nothing if the write fails midway', async () => {
    await seed(db);

    const before = await dump(db);

    // Fails after the data key and the settings have been written
    await db.run(
      'CREATE TRIGGER test_interference BEFORE UPDATE ON issued_token ' +
        "BEGIN SELECT RAISE(ABORT, 'simulated failure'); END",
    );

    await expect(rotateDataKey(db, SECRET)).rejects.toThrow('simulated failure');
    await expect(dump(db)).resolves.toEqual(before);
    await expect(readBack(db)).resolves.toEqual(EXPECTED);
  });

  test.each([
    [
      'changes a value',
      "UPDATE setting SET ciphertext = ciphertext || 'A' WHERE key = 'credentials';",
    ],
    [
      'adds a value',
      "INSERT OR IGNORE INTO setting (key, ciphertext, updated_at) VALUES ('new', " +
        "'1000.AAAA.AAAA', 0);",
    ],
    ['re-wraps the key', "UPDATE data_key SET wrapped = wrapped || 'A';"],
  ])('asks to try again if something else %s meanwhile', async (_name, statement) => {
    await seed(db);

    const before = await dump(db);

    // Once the values have been read, while they’re being staged
    await db.run(
      'CREATE TRIGGER test_interference AFTER INSERT ON data_key_rotation_value ' +
        `BEGIN ${statement} END`,
    );

    await expect(rotateDataKey(db, SECRET)).rejects.toMatchObject({
      status: 409,
      code: 'data_key_changed',
    });

    const after = await dump(db);

    expect(after.data_key[0].version).toBe(before.data_key[0].version);
    expect(after.session).toEqual(before.session);
    expect(after.issued_token).toEqual(before.issued_token);
    expect(after.provider_account).toEqual(before.provider_account);
    expect(after.staged).toEqual([]);
  });

  test('refuses values sealed with the old key afterwards', async () => {
    await seed(db);

    const oldKeys = await getKeys(db);

    await rotateDataKey(db, SECRET);

    const before = await dump(db);

    await expect(setSecretSetting(db, oldKeys, 'credentials', 'late')).rejects.toThrow(
      'data_key_stale',
    );
    await expect(setSecretSetting(db, oldKeys, 'another', 'late')).rejects.toThrow(
      'data_key_stale',
    );
    await expect(
      updateRefreshToken(db, 'github', 'u1', {
        ciphertext: await encryptValue(oldKeys, 'late', getRefreshTokenAad('github', 'u1')),
        expiresAt: 0,
      }),
    ).rejects.toThrow('data_key_stale');
    await expect(
      insertToken(db, {
        id: 't2',
        user_id: 'u1',
        session_id: null,
        kind: 'user',
        role: 'github',
        ...(await sealIssuedToken(oldKeys, 't2', 'late')),
        issued_at: 0,
        expires_at: 0,
      }),
    ).rejects.toThrow('data_key_stale');
    await expect(
      issueCode(db, {
        userId: 'u1',
        codeChallenge: 'c',
        redirectUri: REDIRECT_URI,
        pending: { keys: oldKeys, link: /** @type {any} */ (LINK) },
      }),
    ).rejects.toThrow('data_key_stale');
    await expect(dump(db)).resolves.toEqual(before);
  });

  test('refuses while the data key is locked', async () => {
    await seed(db);

    const before = await dump(db);

    await expect(rotateDataKey(db, NEW_SECRET)).rejects.toMatchObject({ code: 'data_key_locked' });
    await expect(dump(db)).resolves.toEqual(before);
  });
});

describe('site binding', () => {
  test('a new data key names the site', async () => {
    const keys = await getKeys(db);
    const encrypted = await encryptValue(keys, 'value', 'aad');

    expect(keys.version).toBe(SITE_BOUND_VERSION);
    expect(keys.siteId).toMatch(/^[\w-]{36}$/);
    await expect(decryptValue(keys, encrypted, 'aad')).resolves.toBe('value');
    await expect(decryptValue({ ...keys, siteId: 'other' }, encrypted, 'aad')).resolves.toBeNull();
    await expect(
      decryptValue({ ...keys, siteId: undefined }, encrypted, 'aad'),
    ).resolves.toBeNull();
  });

  test('refuses a data key and values copied from another site', async () => {
    await seed(db);
    await seed(otherDb);
    await rotateDataKey(db, SECRET);
    await rotateDataKey(otherDb, SECRET);

    const [key] = (await dump(db)).data_key;
    const [setting] = (await dump(db)).setting;
    const otherKeys = await getKeys(otherDb);

    await expect(
      decryptValue(otherKeys, setting.ciphertext, getSettingAad('credentials')),
    ).resolves.toBeNull();

    await otherDb.run('UPDATE data_key SET version = ?, wrapped = ?', [key.version, key.wrapped]);
    clearDataKeyCache();

    await expect(getDataKeys(otherDb, SECRET)).resolves.toEqual({ status: 'locked' });
  });

  test('keeps an old key and its values as they are until it’s rotated', async () => {
    await seedOldFormat(db, 3);

    const keys = await getKeys(db);

    expect(keys).toMatchObject({ version: 3, siteId: undefined });
    await expect(getSecretSetting(db, keys, 'credentials')).resolves.toBe('old secret');

    // Written in the old format too, and re-wrapping keeps it
    await setSecretSetting(db, keys, 'added', 'added secret');
    await rewrapDataKey(db, { previousSecret: SECRET, secret: NEW_SECRET });

    const rewrapped = await getKeys(db, NEW_SECRET);

    expect(rewrapped).toMatchObject({ version: 3, siteId: undefined });
    await expect(getSecretSetting(db, rewrapped, 'added')).resolves.toBe('added secret');

    await expect(rotateDataKey(db, NEW_SECRET)).resolves.toMatchObject({
      version: SITE_BOUND_VERSION,
      rotated: { setting: 2 },
    });

    const rotated = await getKeys(db, NEW_SECRET);

    expect(rotated.siteId).toBeDefined();
    await expect(getSecretSetting(db, rotated, 'credentials')).resolves.toBe('old secret');
    await expect(getSecretSetting(db, rotated, 'added')).resolves.toBe('added secret');
  });

  test('a re-key of an old key names the site', async () => {
    await seedOldFormat(db, 3);

    await expect(rekeyDataKey(db, NEW_SECRET)).resolves.toBe(SITE_BOUND_VERSION);
    expect((await getKeys(db, NEW_SECRET)).siteId).toBeDefined();
  });
});

describe('getDataKeys()', () => {
  test('doesn’t cache keys cleared while they were being read', async () => {
    await getKeys(db);
    clearDataKeyCache();

    const selectFrom = db.selectFrom.bind(db);
    const spy = vi.spyOn(db, 'selectFrom').mockImplementationOnce((table) => {
      clearDataKeyCache(db);

      return selectFrom(table);
    });

    await getKeys(db);
    spy.mockRestore();
    await db.run("UPDATE data_key SET wrapped = 'x.x'");

    await expect(getDataKeys(db, SECRET)).resolves.toEqual({ status: 'locked' });
  });
});
