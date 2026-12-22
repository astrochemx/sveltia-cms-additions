import { HttpError } from '../http/errors.js';
import { applyRotation, listCiphertexts } from '../store/rotation.js';

import {
  clearDataKeyCache,
  createDataKey,
  decryptValue,
  encryptValue,
  getDataKeys,
  getNextVersion,
  openStoredDataKey,
} from './data-key.js';
import { ENCRYPTED_COLUMNS } from './encrypted-columns.js';

/**
 * @import { Database } from '../../types.js';
 * @import { CiphertextRow } from '../store/rotation.js';
 */

/**
 * Count values by kind.
 * @param {CiphertextRow[]} rows Values.
 * @returns {Record<string, number>} Counts, leaving out the kinds with none.
 */
const countByKind = (rows) =>
  rows.reduce(
    (counts, { kind }) => ({ ...counts, [kind]: (counts[kind] ?? 0) + 1 }),
    /** @type {Record<string, number>} */ ({}),
  );

/**
 * Replace the data key with a new one, re-encrypting everything stored with it, and end every
 * session, as they’re signed with a key derived from it. Unlike a re-key, nothing readable is lost:
 * connections, accounts and issued tokens stay. A value the current key can’t decrypt, which nothing
 * else could read either, is discarded: a setting, issued token or pending link with its row, and a
 * refresh token alone.
 *
 * Everything is encrypted before anything is written, and then written in one atomic step, so a
 * failure leaves the old key and values as they were.
 * @param {Database} db Database.
 * @param {string} secret Admin secret.
 * @returns {Promise<{ version: number, rotated: Record<string, number>,
 * discarded: Record<string, number> }>} Version of the new key, and how many values of each kind
 * were re-encrypted and discarded.
 * @throws {HttpError} If the data key is locked, or something changed during the rotation, which
 * can then be tried again.
 */
export const rotateDataKey = async (db, secret) => {
  // Creates the key, if there is none yet
  clearDataKeyCache(db);
  await getDataKeys(db, secret);

  const current = await openStoredDataKey(db, secret);

  if (!current) {
    throw new HttpError(
      409,
      'data_key_locked',
      'The data key can’t be unlocked with the current admin secret. Re-wrap or re-key it first.',
    );
  }

  const version = getNextVersion(current.row.version);
  const next = await createDataKey(db, secret, version);

  const aadGetters = new Map(ENCRYPTED_COLUMNS.map(({ table, getAad }) => [table, getAad]));

  const values = await Promise.all(
    (await listCiphertexts(db, ENCRYPTED_COLUMNS)).map(async (row) => {
      const getAad = /** @type {(key: string[]) => string} */ (aadGetters.get(row.kind));
      const aad = getAad([row.id, row.id2]);
      const plaintext = await decryptValue(current.keys, row.ciphertext, aad);

      return {
        ...row,
        replacement: plaintext === null ? null : await encryptValue(next.keys, plaintext, aad),
      };
    }),
  );

  try {
    await applyRotation(db, {
      from: current.row,
      to: { version, wrapped: next.wrapped },
      values,
    });
  } catch (error) {
    if (String(/** @type {any} */ (error)?.message).includes('data_key_rotation_conflict')) {
      throw new HttpError(
        409,
        'data_key_changed',
        'The data changed while the data key was being rotated. Try again.',
      );
    }

    throw error;
  } finally {
    clearDataKeyCache(db);
  }

  return {
    version,
    rotated: countByKind(values.filter(({ replacement }) => replacement !== null)),
    discarded: countByKind(values.filter(({ replacement }) => replacement === null)),
  };
};
