import { getPendingLinkAad } from '../auth/flows.js';
import { getAad as getIssuedTokenAad } from '../issued-tokens.js';
import { getRefreshTokenAad } from '../provider-accounts.js';
import { getAad as getSettingAad } from '../settings.js';

/**
 * A column holding values encrypted with the data key.
 * @typedef {object} EncryptedColumn
 * @property {string} table Table. Each has one such column, as the staged values of a rotation are
 * told apart by table.
 * @property {string} column Column with the ciphertext.
 * @property {[string] | [string, string]} primaryKey Columns of the primary key.
 * @property {(key: string[]) => string} getAad Get the AAD of a row’s value from its primary key, as
 * the module that stores it builds it.
 * @property {'row' | string[]} discard What goes when a value can’t be decrypted: the whole row, or
 * the named columns, set to `NULL`.
 */

/**
 * Every column encrypted with the data key, which a rotation of the key re-encrypts. The triggers of
 * the `data-key-rotation` migration cover the same columns and discard what this says, so a new one
 * needs a migration that adds it to them; `encrypted-columns.test.js` checks that they agree with
 * each other and with the schema.
 * @type {EncryptedColumn[]}
 */
export const ENCRYPTED_COLUMNS = [
  {
    table: 'setting',
    column: 'ciphertext',
    primaryKey: ['key'],
    /**
     * Get the AAD of a secret setting.
     * @param {string[]} key Setting key.
     * @returns {string} AAD.
     */
    getAad: ([key]) => getSettingAad(key),
    discard: 'row',
  },
  {
    table: 'issued_token',
    column: 'token_ciphertext',
    primaryKey: ['id'],
    /**
     * Get the AAD of an issued token.
     * @param {string[]} key Token ID.
     * @returns {string} AAD.
     */
    getAad: ([id]) => getIssuedTokenAad(id),
    discard: 'row',
  },
  {
    table: 'provider_account',
    column: 'refresh_token_ciphertext',
    primaryKey: ['user_id', 'provider'],
    /**
     * Get the AAD of a refresh token.
     * @param {string[]} key User ID and provider ID.
     * @returns {string} AAD.
     */
    getAad: ([userId, provider]) => getRefreshTokenAad(provider, userId),
    // The account stays, to sign in with again
    discard: ['refresh_token_ciphertext', 'refresh_token_expires_at'],
  },
  {
    table: 'auth_code',
    column: 'link_ciphertext',
    primaryKey: ['code_hash'],
    /**
     * Get the AAD of a pending link.
     * @param {string[]} key Hash of the code.
     * @returns {string} AAD.
     */
    getAad: ([codeHash]) => getPendingLinkAad(codeHash),
    discard: 'row',
  },
];
