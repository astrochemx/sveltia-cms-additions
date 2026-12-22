import { getAdminSecretStatus, isWeakAdminSecret } from '../admin-secret-strength.js';
import { HttpError } from '../http/errors.js';
import {
  addFirstDataKey,
  getDataKeyRow,
  putDataKey,
  updateWrappedDataKey,
} from '../store/data-key.js';
import { addSetting, getSettingRow } from '../store/settings.js';

import { fromBase64Url, getRandomBytes, toBase64Url, toUtf8 } from './encoding.js';

/**
 * @import { Database, DataKeys, DataKeyState } from '../../types.js';
 * @import { DataKeyRow } from '../store/data-key.js';
 */

/**
 * How long derived keys are cached in an isolate. A re-key in another isolate takes effect here
 * within this time.
 */
const CACHE_TTL = 60 * 1000;

/**
 * HKDF salt shared by every derivation. Keys are separated by their `info` strings.
 */
const HKDF_SALT = toUtf8('sveltia-cms-additions');

/**
 * First data key version whose AADs name the site. Every key generated from now on, on the first
 * use, at a re-key or a rotation, gets at least this version. A key below it was generated before
 * the AADs named the site, one version per re-key from `1`, and keeps that format until it’s
 * replaced.
 */
export const SITE_BOUND_VERSION = 1000;

/**
 * Get the version of the data key that replaces another.
 * @param {number} version Version of the current key, `0` without one.
 * @returns {number} Version of the new key.
 */
export const getNextVersion = (version) => Math.max(version + 1, SITE_BOUND_VERSION);

/**
 * Get the site ID the AADs of a data key name, if its version has them do so. It’s the `site_id`
 * setting, as `getSiteId` in `../settings.js` reads and creates it, which that module can’t provide
 * here, as it imports this one.
 * @param {Database} db Database.
 * @param {number} version Data key version.
 * @returns {Promise<string | undefined>} Site ID, or `undefined` for a key in the old format.
 */
const getBoundSiteId = async (db, version) => {
  if (version < SITE_BOUND_VERSION) {
    return undefined;
  }

  let row = await getSettingRow(db, 'site_id');

  if (!row) {
    await addSetting(db, {
      key: 'site_id',
      value: JSON.stringify(crypto.randomUUID()),
      ciphertext: null,
      updated_by: null,
      updated_at: Date.now(),
    });
    row = await getSettingRow(db, 'site_id');
  }

  return JSON.parse(/** @type {string} */ (row?.value));
};

/**
 * Bind an AAD to a site, so a value copied from another site’s database can’t be decrypted.
 * @param {string} aad Where the value is stored.
 * @param {string | undefined} siteId Site ID, or `undefined` for a key in the old format.
 * @returns {string} AAD.
 */
const bindToSite = (aad, siteId) => (siteId === undefined ? aad : `site:${siteId}:${aad}`);

/**
 * Cached keys, by database and wrapping secret: every tenant has its own data key, and several
 * tenants can share an isolate.
 * @type {WeakMap<Database, { cacheKey: string, state: DataKeyState, expires: number }>}
 */
let caches = new WeakMap();

/**
 * How many times every database’s cached keys have been cleared, and each one’s, so keys read
 * before a clear aren’t cached after it.
 */
let clearCount = 0;
/** @type {WeakMap<Database, number>} */
const clearCounts = new WeakMap();

/**
 * Get a value that changes whenever a database’s cached keys are cleared.
 * @param {Database} db Database.
 * @returns {string} Value.
 */
const getCacheGeneration = (db) => `${clearCount}.${clearCounts.get(db) ?? 0}`;

/**
 * Clear the cached keys. Called after the data key changes, and by tests.
 * @param {Database} [db] Database whose keys to clear. Default: every database’s.
 */
export const clearDataKeyCache = (db) => {
  if (db) {
    caches.delete(db);
    clearCounts.set(db, (clearCounts.get(db) ?? 0) + 1);
  } else {
    caches = new WeakMap();
    clearCount += 1;
  }
};

/**
 * Import key material for HKDF.
 * @param {Uint8Array} material Key material.
 * @returns {Promise<CryptoKey>} HKDF key.
 */
const importHkdfKey = (material) =>
  crypto.subtle.importKey('raw', material, 'HKDF', false, ['deriveKey', 'deriveBits']);

/**
 * Derive an AES-GCM key with HKDF-SHA-256.
 * @param {CryptoKey} baseKey HKDF key.
 * @param {string} info Purpose of the key.
 * @returns {Promise<CryptoKey>} AES-GCM key.
 */
const deriveAesKey = (baseKey, info) =>
  crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: toUtf8(info) },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

/**
 * Derive the key-encryption key that wraps the data key, from `ADMIN_SECRET`.
 * @param {string} secret Admin secret.
 * @returns {Promise<CryptoKey>} AES-GCM key.
 */
const deriveWrappingKey = async (secret) =>
  deriveAesKey(await importHkdfKey(toUtf8(secret)), 'data key wrapping v1');

/**
 * Encrypt bytes with AES-GCM under a random 96-bit IV.
 * @param {CryptoKey} key AES-GCM key.
 * @param {Uint8Array} plaintext Bytes to encrypt.
 * @param {string} aad Additional authenticated data, binding the ciphertext to where it’s stored.
 * @returns {Promise<string>} `<iv>.<ciphertext>`, both base64url.
 */
const seal = async (key, plaintext, aad) => {
  const iv = getRandomBytes(12);

  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: toUtf8(aad) },
    key,
    plaintext,
  );

  return `${toBase64Url(iv)}.${toBase64Url(ciphertext)}`;
};

/**
 * Decrypt a value produced by {@link seal}.
 * @param {CryptoKey} key AES-GCM key.
 * @param {string} sealed `<iv>.<ciphertext>`.
 * @param {string} aad Additional authenticated data used when sealing.
 * @returns {Promise<Uint8Array | null>} Bytes, or `null` if the key, the AAD or the data is wrong.
 */
const open = async (key, sealed, aad) => {
  const [iv, ciphertext] = sealed.split('.');

  try {
    return new Uint8Array(
      await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: fromBase64Url(iv), additionalData: toUtf8(aad) },
        key,
        fromBase64Url(ciphertext),
      ),
    );
  } catch {
    return null;
  }
};

/**
 * Get the AAD for the wrapped data key of the given version.
 * @param {number} version Data key version.
 * @param {string | undefined} siteId Site ID, or `undefined` for a key in the old format.
 * @returns {string} AAD.
 */
const getWrapAad = (version, siteId) => bindToSite(`data_key:wrapped:${version}`, siteId);

/**
 * Wrap a data key with the admin secret.
 * @param {string} secret Admin secret.
 * @param {Uint8Array} dataKey Raw data key.
 * @param {number} version Data key version.
 * @param {string | undefined} siteId Site ID, or `undefined` for a key in the old format.
 * @returns {Promise<string>} Wrapped key.
 */
const wrapDataKey = async (secret, dataKey, version, siteId) =>
  seal(await deriveWrappingKey(secret), dataKey, getWrapAad(version, siteId));

/**
 * Unwrap a data key with the admin secret.
 * @param {string} secret Admin secret.
 * @param {DataKeyRow} row Stored key.
 * @param {string | undefined} siteId Site ID, or `undefined` for a key in the old format.
 * @returns {Promise<Uint8Array | null>} Raw data key, or `null` if the secret or the site is wrong.
 */
const unwrapDataKey = async (secret, { version, wrapped }, siteId) =>
  open(await deriveWrappingKey(secret), wrapped, getWrapAad(version, siteId));

/**
 * Derive the working keys from the raw data key.
 * @param {Uint8Array} dataKey Raw data key.
 * @param {number} version Data key version.
 * @param {string | undefined} siteId Site ID, or `undefined` for a key in the old format.
 * @returns {Promise<DataKeys>} Keys.
 */
const deriveKeys = async (dataKey, version, siteId) => {
  const baseKey = await importHkdfKey(dataKey);

  const signingBits = await crypto.subtle.deriveBits(
    { name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info: toUtf8('session signing v1') },
    baseKey,
    256,
  );

  return {
    version,
    siteId,
    encryptionKey: await deriveAesKey(baseKey, 'value encryption v1'),
    signingSecret: toBase64Url(signingBits),
  };
};

/**
 * Generate a data key of the given version, wrapped with the admin secret, without storing it.
 * @param {Database} db Database.
 * @param {string} secret Admin secret.
 * @param {number} version Version of the new key.
 * @returns {Promise<{ wrapped: string, keys: DataKeys }>} Wrapped key and the keys derived from it.
 */
export const createDataKey = async (db, secret, version) => {
  const siteId = await getBoundSiteId(db, version);
  const dataKey = getRandomBytes(32);

  return {
    wrapped: await wrapDataKey(secret, dataKey, version, siteId),
    keys: await deriveKeys(dataKey, version, siteId),
  };
};

/**
 * Read the stored data key and unwrap it, bypassing the cache, for a change that has to start from
 * what’s stored now.
 * @param {Database} db Database.
 * @param {string} secret Admin secret.
 * @returns {Promise<{ row: DataKeyRow, keys: DataKeys } | null>} Stored key and the keys derived
 * from it, or `null` if there is no key, or the secret can’t unlock it.
 */
export const openStoredDataKey = async (db, secret) => {
  const row = await getDataKeyRow(db);

  if (!row) {
    return null;
  }

  const siteId = await getBoundSiteId(db, row.version);
  const dataKey = await unwrapDataKey(secret, row, siteId);

  return dataKey ? { row, keys: await deriveKeys(dataKey, row.version, siteId) } : null;
};

/**
 * Get the keys derived from the data key, unwrapping it with the admin secret. On the very first
 * call, a data key is generated, unless the secret is weak, as only a site that already has one goes
 * on using such a secret. If the admin secret was replaced without re-wrapping the data key, the key
 * is reported as locked until it’s re-wrapped with the previous secret or re-keyed.
 * @param {Database} db Database.
 * @param {string} secret Admin secret.
 * @returns {Promise<DataKeyState>} State, with the keys if unlocked; `unavailable` if there is no
 * data key yet and the secret is too weak to create one with.
 */
export const getDataKeys = async (db, secret) => {
  const cacheKey = toBase64Url(await crypto.subtle.digest('SHA-256', toUtf8(secret)));

  const cache = caches.get(db);

  if (cache && cache.cacheKey === cacheKey && cache.expires > Date.now()) {
    return cache.state;
  }

  const generation = getCacheGeneration(db);
  let row = await getDataKeyRow(db);

  if (!row) {
    // Not cached, as there is nothing to unwrap yet
    if (isWeakAdminSecret(secret)) {
      return { status: 'unavailable' };
    }

    const version = getNextVersion(0);
    const { wrapped } = await createDataKey(db, secret, version);

    // Insert only if another request hasn’t done so in the meantime
    await addFirstDataKey(db, { version, wrapped });

    row = /** @type {DataKeyRow} */ (await getDataKeyRow(db));
  }

  const siteId = await getBoundSiteId(db, row.version);
  const dataKey = await unwrapDataKey(secret, row, siteId);

  /** @type {DataKeyState} */
  const state = dataKey
    ? { status: 'ok', keys: await deriveKeys(dataKey, row.version, siteId) }
    : { status: 'locked' };

  // Unless the key was replaced while it was being read, in which case this one is out of date
  if (getCacheGeneration(db) === generation) {
    caches.set(db, { cacheKey, state, expires: Date.now() + CACHE_TTL });
  }

  return state;
};

/**
 * Get the keys derived from the data key with the admin secret the service is configured with, if
 * that secret is good enough to use.
 * @param {Database} db Database.
 * @param {string | undefined} secret Admin secret, as configured.
 * @returns {Promise<DataKeyState>} State, with the keys if unlocked; `unavailable` if
 * `ADMIN_SECRET` isn’t configured properly.
 */
export const getDataKeyState = async (db, secret) =>
  secret !== undefined && getAdminSecretStatus(secret) === 'ok'
    ? getDataKeys(db, secret)
    : { status: 'unavailable' };

/**
 * Re-wrap the data key with a new admin secret, after the secret was changed in the platform’s
 * settings. Nothing else changes.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string} args.previousSecret Admin secret the data key is currently wrapped with.
 * @param {string} args.secret New admin secret.
 * @returns {Promise<void>}
 * @throws {HttpError} If there is no data key, or the previous secret is wrong.
 */
export const rewrapDataKey = async (db, { previousSecret, secret }) => {
  const row = await getDataKeyRow(db);

  if (!row) {
    throw new HttpError(409, 'no_data_key', 'There is no data key to re-wrap.');
  }

  const siteId = await getBoundSiteId(db, row.version);
  const dataKey = await unwrapDataKey(previousSecret, row, siteId);

  if (!dataKey) {
    throw new HttpError(400, 'wrong_previous_secret', 'The previous admin secret is wrong.');
  }

  const updated = await updateWrappedDataKey(db, {
    version: row.version,
    wrapped: await wrapDataKey(secret, dataKey, row.version, siteId),
  });

  // Re-keyed meanwhile, which a request on another instance could do
  if (!updated) {
    throw new HttpError(409, 'data_key_changed', 'The data key has just changed. Try again.');
  }

  clearDataKeyCache(db);
};

/**
 * Replace the data key with a new one after the previous admin secret was lost. Everything
 * encrypted with the old key becomes unreadable, so the caller deletes it.
 * @param {Database} db Database.
 * @param {string} secret Current admin secret.
 * @returns {Promise<number>} Version of the new data key.
 */
export const rekeyDataKey = async (db, secret) => {
  const row = await getDataKeyRow(db);
  const version = getNextVersion(row?.version ?? 0);
  const { wrapped } = await createDataKey(db, secret, version);

  await putDataKey(db, { version, wrapped });
  clearDataKeyCache(db);

  return version;
};

/**
 * Encrypt a string with the data key.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} plaintext String to encrypt.
 * @param {string} aad Where the value is stored, e.g. `table:column:row id`. The site is added to
 * it here, so callers leave it out.
 * @returns {Promise<string>} `<key version>.<iv>.<ciphertext>`.
 */
export const encryptValue = async (keys, plaintext, aad) => {
  const sealed = await seal(keys.encryptionKey, toUtf8(plaintext), bindToSite(aad, keys.siteId));

  return `${keys.version}.${sealed}`;
};

/**
 * Decrypt a string encrypted with {@link encryptValue}.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} encrypted Encrypted value.
 * @param {string} aad AAD used when encrypting.
 * @returns {Promise<string | null>} String, or `null` if it was encrypted with another data key,
 * stored elsewhere or tampered with.
 */
export const decryptValue = async (keys, encrypted, aad) => {
  const [version, ...sealed] = encrypted.split('.');

  if (Number(version) !== keys.version) {
    return null;
  }

  const boundAad = bindToSite(aad, keys.siteId);
  const plaintext = await open(keys.encryptionKey, sealed.join('.'), boundAad);

  return plaintext ? new TextDecoder().decode(plaintext) : null;
};
