import { decryptValue, encryptValue } from './crypto/data-key.js';
import { sha256Base64Url } from './crypto/encoding.js';
import { findUsableToken } from './store/tokens.js';

/**
 * Encryption and lookup of the tokens stored in `issued_token`: the ones the service minted, and
 * the users’ own tokens on the provider.
 * @import { DataKeys, Database } from '../types.js';
 */

/**
 * A token is replaced when it has less than this left, so the CMS never holds one about to expire.
 */
const MIN_REMAINING_LIFETIME = 10 * 60 * 1000;

/**
 * Get the AAD of a stored token. Changing it would leave the stored tokens impossible to decrypt.
 * @param {string} id Row ID.
 * @returns {string} AAD.
 */
export const getAad = (id) => `issued_token:token_ciphertext:${id}`;

/**
 * Hash a token for lookups without decrypting.
 * @param {string} token Token.
 * @returns {Promise<string>} Hash.
 */
export const hashToken = sha256Base64Url;

/**
 * Get the columns that store a token: its hash and its ciphertext.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Row ID.
 * @param {string} token Token.
 * @returns {Promise<{ token_hash: string, token_ciphertext: string }>} Columns.
 */
export const sealIssuedToken = async (keys, id, token) => ({
  token_hash: await hashToken(token),
  token_ciphertext: await encryptValue(keys, token, getAad(id)),
});

/**
 * Decrypt a stored token.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Row ID.
 * @param {string} ciphertext Ciphertext.
 * @returns {Promise<string | null>} Token, or `null` if it can’t be decrypted, e.g. after a re-key.
 */
export const openIssuedToken = (keys, id, ciphertext) => decryptValue(keys, ciphertext, getAad(id));

/**
 * Get the stored token of a session for a role, or of a user’s own, that still has enough time
 * left, decrypted.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {{ sessionId: string, role: string } | { userId: string }} owner Session and role, for an
 * installation token, or user, for their own token.
 * @returns {Promise<{ token: string, expiresAt: string } | null>} Token and its expiry, as ISO
 * 8601, or `null` if there’s none or it can’t be decrypted.
 */
export const findUsableIssuedToken = async (db, keys, owner) => {
  const row = await findUsableToken(db, owner, Date.now() + MIN_REMAINING_LIFETIME);
  const token = row ? await openIssuedToken(keys, row.id, row.token_ciphertext) : null;

  return row && token ? { token, expiresAt: new Date(row.expires_at).toISOString() } : null;
};
