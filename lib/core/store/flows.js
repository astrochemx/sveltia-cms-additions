/**
 * Storage of the sign-ins through a provider in progress (`auth_flow`), and of the one-time codes
 * the CMS exchanges for a session (`auth_code`). The rules, e.g. what a valid flow is, are in
 * `../auth/flows.js`; this module only reads and writes the rows, with queries that work on any
 * database Kysely supports.
 * @import { Database } from '../../types.js';
 */

/**
 * A sign-in in progress, as stored.
 * @typedef {object} FlowRow
 * @property {string} state State sent to the provider, or the link reference.
 * @property {string} provider Provider, e.g. `github`, or `github-link` for a link reference.
 * @property {string} redirect_uri CMS page to return to.
 * @property {string} client_state State the CMS sent.
 * @property {string} code_challenge PKCE challenge.
 * @property {string | null} link_user_id User the identity is linked to, for a link.
 * @property {number} expires_at Expiry date.
 */

/**
 * A one-time code, as stored.
 * @typedef {object} CodeRow
 * @property {string} code_hash Hash of the code.
 * @property {string} user_id User who signed in.
 * @property {string} code_challenge PKCE challenge.
 * @property {string} redirect_uri Page it was issued for.
 * @property {number} expires_at Expiry date.
 * @property {string | null} link_ciphertext Pending link, encrypted, for a link.
 * @property {string | null} [otp_hash] Hash of the short code a link sent by email carries too,
 * which the user can type instead of opening the link.
 * @property {number} [otp_attempts] Guesses at the short code so far, right or wrong.
 */

/**
 * Store a sign-in in progress, dropping the expired ones.
 * @param {Database} db Database.
 * @param {FlowRow} flow Flow.
 * @returns {Promise<void>}
 */
export const insertFlow = async (db, flow) => {
  await db.deleteFrom('auth_flow').where('expires_at', '<=', Date.now()).execute();
  await db.insertInto('auth_flow').values(flow).execute();
};

/**
 * Take a sign-in in progress out of storage, which can only be done once: the row is deleted and
 * returned in one statement, so two requests can’t both get it.
 * @param {Database} db Database.
 * @param {string} state State.
 * @returns {Promise<FlowRow | undefined>} Flow, whether it’s still valid or not.
 */
export const takeFlowRow = (db, state) =>
  db.deleteFrom('auth_flow').where('state', '=', state).returningAll().executeTakeFirst();

/**
 * Store a one-time code, dropping the expired ones.
 * @param {Database} db Database.
 * @param {CodeRow} code Code.
 * @returns {Promise<void>}
 */
export const insertCode = async (db, code) => {
  await db.deleteFrom('auth_code').where('expires_at', '<=', Date.now()).execute();
  await db.insertInto('auth_code').values(code).execute();
};

/**
 * Take a one-time code out of storage, which can only be done once, like {@link takeFlowRow}.
 * @param {Database} db Database.
 * @param {string} codeHash Hash of the code.
 * @returns {Promise<CodeRow | undefined>} Code, whether it’s still valid or not.
 */
export const takeCodeRow = (db, codeHash) =>
  db.deleteFrom('auth_code').where('code_hash', '=', codeHash).returningAll().executeTakeFirst();

/**
 * Delete the codes with a short code issued for a PKCE challenge, so a short code is only ever
 * checked against one, whichever challenge the browser asking for it chose. Codes without one, e.g.
 * of a sign-in through a provider, stay.
 * @param {Database} db Database.
 * @param {string} codeChallenge PKCE challenge.
 * @returns {Promise<void>}
 */
export const deleteEmailCodesByChallenge = async (db, codeChallenge) => {
  await db
    .deleteFrom('auth_code')
    .where('code_challenge', '=', codeChallenge)
    .where('otp_hash', 'is not', null)
    .execute();
};

/**
 * Count a guess at the short code issued for a PKCE challenge, before it’s checked, so concurrent
 * guesses can’t go past the limit: the count goes up in one statement, and only while it’s under
 * the limit. Should there be more than one code for the challenge, e.g. from links asked for at the
 * same moment, every one of them counts the guess, which is checked against one, so the limit
 * holds for the challenge as a whole.
 * @param {Database} db Database.
 * @param {string} codeChallenge PKCE challenge.
 * @param {number} maxAttempts Most guesses allowed.
 * @returns {Promise<CodeRow | undefined>} Code, as counted, unless there is none with a short code
 * for the challenge, or no guesses are left.
 */
export const countCodeGuess = (db, codeChallenge, maxAttempts) =>
  db
    .updateTable('auth_code')
    .set((eb) => ({ otp_attempts: eb('otp_attempts', '+', 1) }))
    .where('code_challenge', '=', codeChallenge)
    .where('otp_hash', 'is not', null)
    .where('otp_attempts', '<', maxAttempts)
    .returningAll()
    .executeTakeFirst();

/**
 * List the users with a short code issued for a PKCE challenge.
 * @param {Database} db Database.
 * @param {string} codeChallenge PKCE challenge.
 * @returns {Promise<string[]>} User IDs, without duplicates.
 */
export const listEmailCodeUsers = async (db, codeChallenge) => {
  const rows = await db
    .selectFrom('auth_code')
    .select('user_id')
    .distinct()
    .where('code_challenge', '=', codeChallenge)
    .where('otp_hash', 'is not', null)
    .execute();

  return rows.map(({ user_id: userId }) => userId);
};

/**
 * Delete a user’s sign-ins in progress: their link references and their unused codes.
 * @param {Database} db Database.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
export const deleteUserFlows = async (db, userId) => {
  await db.deleteFrom('auth_flow').where('link_user_id', '=', userId).execute();
  await db.deleteFrom('auth_code').where('user_id', '=', userId).execute();
};
