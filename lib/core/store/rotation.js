/**
 * Storage of a rotation of the data key: reading every encrypted value, and replacing them all at
 * once with the key. Which columns are encrypted is listed in `../crypto/encrypted-columns.js`.
 * @import { Database } from '../../types.js';
 * @import { EncryptedColumn } from '../crypto/encrypted-columns.js';
 */

/**
 * An encrypted value, and where it’s stored.
 * @typedef {object} CiphertextRow
 * @property {string} kind Table.
 * @property {string} id Key of the row: setting key, token ID, user ID or code hash.
 * @property {string} id2 Second part of the key: the provider of an account, or `''`.
 * @property {string} ciphertext Value.
 */

/**
 * List every encrypted value.
 * @param {Database} db Database.
 * @param {EncryptedColumn[]} columns Encrypted columns.
 * @returns {Promise<CiphertextRow[]>} Values.
 */
export const listCiphertexts = async (db, columns) =>
  (
    await Promise.all(
      columns.map(async ({ table, column, primaryKey: [key, key2] }) => {
        // The names come from the registry, so the query can’t be typed
        const rows = await /** @type {any} */ (db)
          .selectFrom(table)
          .select([`${key} as id`, `${column} as ciphertext`, ...(key2 ? [`${key2} as id2`] : [])])
          .where(column, 'is not', null)
          .execute();

        return rows.map((/** @type {any} */ row) => ({ id2: '', ...row, kind: table }));
      }),
    )
  ).flat();

/**
 * Replace the data key and every encrypted value, and end every session, in one atomic step. The
 * values are staged first, which changes nothing, and a single `INSERT` then has a trigger apply
 * them.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {{ version: number, wrapped: string }} args.from Stored key the values were read with.
 * @param {{ version: number, wrapped: string }} args.to New key.
 * @param {(CiphertextRow & { replacement: string | null })[]} args.values Every value, with what
 * replaces it, or `null` to discard it.
 * @returns {Promise<void>}
 * @throws {Error} With `data_key_rotation_conflict` in the message, if the key or a value has
 * changed since it was read, in which case nothing has changed.
 */
export const applyRotation = async (db, { from, to, values }) => {
  const rotationId = crypto.randomUUID();

  // What an interrupted rotation left behind
  await db.deleteFrom('data_key_rotation_value').execute();

  try {
    // One at a time, which keeps each statement within the limits on its parameters
    await values.reduce(async (previous, { kind, id, id2, ciphertext, replacement }) => {
      await previous;
      await db
        .insertInto('data_key_rotation_value')
        .values({
          rotation_id: rotationId,
          kind,
          row_id: id,
          row_id2: id2,
          old_ciphertext: ciphertext,
          new_ciphertext: replacement,
        })
        .execute();
    }, Promise.resolve());

    await db
      .insertInto('data_key_rotation')
      .values({
        id: rotationId,
        from_version: from.version,
        from_wrapped: from.wrapped,
        version: to.version,
        wrapped: to.wrapped,
      })
      .execute();
  } finally {
    await db.deleteFrom('data_key_rotation_value').where('rotation_id', '=', rotationId).execute();
  }
};

/**
 * List the users who have a session.
 * @param {Database} db Database.
 * @returns {Promise<string[]>} User IDs.
 */
export const listSessionUserIds = async (db) =>
  (await db.selectFrom('session').select('userId').distinct().execute()).map(
    ({ userId }) => userId,
  );
