import { getAllowedDomains, isOriginAllowed } from '../allowed-domains.js';
import { decryptValue, encryptValue } from '../crypto/data-key.js';
import {
  BASE64URL_256_BIT_REGEX,
  getRandomToken,
  sha256Base64Url as sha256,
  toUtf8,
} from '../crypto/encoding.js';
import { getCmsPages, isCmsPage } from '../email.js';
import { HttpError } from '../http/errors.js';
import {
  countCodeGuess,
  deleteEmailCodesByChallenge,
  deleteUserFlows,
  insertCode,
  insertFlow,
  listEmailCodeUsers,
  takeCodeRow,
  takeFlowRow,
} from '../store/flows.js';

/**
 * Sign-in through a provider, with this service acting as an OAuth authorization server for the
 * CMS: the CMS sends the user here with a PKCE challenge, the provider sends them back here, and
 * this service sends them on to the CMS with a one-time code that only the holder of the PKCE
 * verifier can exchange for a session.
 */

/**
 * @import { Database } from '../../types.js';
 * @import { DataKeys } from '../crypto/data-key.js';
 * @import { UserTokens } from '../git-provider.js';
 * @import { Auth } from './index.js';
 */

/**
 * How long a sign-in through a provider may take.
 */
export const FLOW_TTL = 10 * 60 * 1000;

/**
 * How long a request to link an account on a provider may wait for the popup to open.
 */
const LINK_TTL = 5 * 60 * 1000;

/**
 * How long a one-time code can be exchanged.
 */
const CODE_TTL = 60 * 1000;

/**
 * Digits of the short code a link sent by email carries too.
 */
const EMAIL_CODE_DIGITS = 8;

/**
 * A short code, without the hyphen it’s shown with.
 */
const EMAIL_CODE_REGEX = new RegExp(`^\\d{${EMAIL_CODE_DIGITS}}$`);

/**
 * Most guesses at a short code, after which it’s gone, along with its link. Only the browser that
 * asked for the link can guess, as a guess needs its PKCE verifier, but whoever asked for a link
 * to someone else’s address holds that verifier.
 */
const MAX_EMAIL_CODE_ATTEMPTS = 3;

/**
 * Longest page a sign-in returns to, as it’s stored and put into emails.
 */
const MAX_REDIRECT_URI_LENGTH = 2000;

/**
 * A PKCE S256 challenge: a base64url-encoded SHA-256 hash.
 */
const CODE_CHALLENGE_REGEX = BASE64URL_256_BIT_REGEX;

/**
 * A sign-in in progress.
 * @typedef {object} AuthFlow
 * @property {string} state State sent to the provider.
 * @property {string} provider Provider, e.g. `github`.
 * @property {string} redirect_uri CMS page to return to.
 * @property {string} client_state State the CMS sent, returned to it as is.
 * @property {string} code_challenge PKCE challenge.
 * @property {string | null} link_user_id User whose account the identity is linked to, for a link
 * rather than a sign-in.
 */

/**
 * A GitHub account to link to a user, with the user-to-server tokens of the authorization, held
 * with the one-time code until the CMS that started the link exchanges it.
 * @typedef {object} PendingLink
 * @property {string} externalId The provider’s ID of the user.
 * @property {string} login Username on the provider.
 * @property {UserTokens} tokens The user’s own tokens there.
 */

/**
 * Get the AAD of a pending link, which ties it to its code.
 * @param {string} codeHash Hash of the code.
 * @returns {string} AAD.
 */
export const getPendingLinkAad = (codeHash) => `auth_code:link_ciphertext:${codeHash}`;

/**
 * Create a random token.
 * @returns {string} Token.
 */
const createRandomToken = () => getRandomToken(32);

/**
 * Create the short code a link sent by email carries too, which the user can type instead of
 * opening the link, e.g. on another device than the one they read their email on.
 * @returns {string} Code: 8 digits, each code equally likely.
 */
export const createEmailCode = () => {
  const range = 10 ** EMAIL_CODE_DIGITS;
  // The largest multiple of the range a 32-bit value can be, so the remainder isn’t biased
  const limit = 2 ** 32 - (2 ** 32 % range);

  for (;;) {
    const [value] = crypto.getRandomValues(new Uint32Array(1));

    if (value < limit) {
      return String(value % range).padStart(EMAIL_CODE_DIGITS, '0');
    }
  }
};

/**
 * Get the hash of a short code, which is tied to the one-time code it goes with.
 * @param {string} codeHash Hash of the one-time code.
 * @param {string} emailCode Short code.
 * @returns {Promise<string>} Hash.
 */
const hashEmailCode = (codeHash, emailCode) => sha256(`${codeHash}:${emailCode}`);

/**
 * Get the error for a code that can’t be exchanged, the same whatever the reason, so it doesn’t tell
 * which check failed.
 * @returns {HttpError} Error.
 */
const getInvalidGrantError = () =>
  new HttpError(400, 'invalid_grant', 'The code is invalid or has expired.');

/**
 * The error for a wrong guess at a short code, the last one included, so wrong guesses can be told
 * apart from other failures and counted against the user.
 */
export class WrongCodeGuessError extends HttpError {}

/**
 * Check the page a sign-in returns to, through a provider or with a link sent by email. Whoever
 * starts a sign-in chooses the page its code goes to, and anyone can start one, so the page has to
 * be the CMS itself: on a domain listed among the allowed domains as it is, as a page under a
 * wildcard domain may be one the starter controls, and on it, the CMS page an admin last saved the
 * settings from, as another page on the domain may be one the starter uploaded, or give the code
 * away, e.g. to an analytics service or in the `Referer` header. The CMS page takes the code out of
 * its URL at once. It can’t carry a username or password, which would be put into the email as
 * they are, and has a maximum length.
 * @param {Database} db Database.
 * @param {string} redirectUri Page.
 * @throws {HttpError} If the sign-in can’t return to it.
 */
export const assertReturnPage = async (db, redirectUri) => {
  if (redirectUri.length > MAX_REDIRECT_URI_LENGTH) {
    throw new HttpError(400, 'invalid_redirect_uri', 'The CMS page URL is too long.');
  }

  const domains = await getAllowedDomains(db);
  const url = URL.canParse(redirectUri) ? new URL(redirectUri) : null;
  const origin = url ? url.origin : null;

  if (url?.username || url?.password) {
    throw new HttpError(
      400,
      'invalid_redirect_uri',
      'The CMS page URL can’t have a username or password.',
    );
  }

  if (!isOriginAllowed(origin, domains)) {
    throw new HttpError(400, 'invalid_redirect_uri', 'The CMS page isn’t on an allowed domain.');
  }

  if (
    !isOriginAllowed(
      origin,
      domains.filter((domain) => !domain.startsWith('*.')),
    )
  ) {
    throw new HttpError(
      400,
      'invalid_redirect_uri',
      'A sign-in can only return to a domain allowed without a wildcard.',
    );
  }

  if (!isCmsPage(await getCmsPages(db), redirectUri)) {
    throw new HttpError(
      400,
      'unknown_cms_page',
      'A sign-in can only return to a CMS page an admin has saved the settings from.',
    );
  }
};

/**
 * Check the parameters the CMS starts a sign-in with. The page to return to has to be the CMS
 * page; see {@link assertReturnPage}.
 * @param {Database} db Database.
 * @param {Record<string, string | undefined>} params Query parameters.
 * @returns {Promise<{ redirectUri: string, clientState: string, codeChallenge: string }>} Checked
 * parameters.
 * @throws {HttpError} If they’re invalid.
 */
export const validateFlowParams = async (db, params) => {
  const {
    redirect_uri: redirectUri = '',
    state: clientState = '',
    code_challenge: codeChallenge = '',
    code_challenge_method: method = 'S256',
  } = params;

  await assertReturnPage(db, redirectUri);

  if (method !== 'S256' || !CODE_CHALLENGE_REGEX.test(codeChallenge)) {
    throw new HttpError(400, 'invalid_request', 'An S256 PKCE challenge is required.');
  }

  if (!clientState || clientState.length > 200) {
    throw new HttpError(400, 'invalid_request', 'A state is required.');
  }

  return { redirectUri, clientState, codeChallenge };
};

/**
 * Record a sign-in in progress.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string} args.provider Provider.
 * @param {string} args.redirectUri CMS page to return to.
 * @param {string} args.clientState State the CMS sent.
 * @param {string} args.codeChallenge PKCE challenge.
 * @param {string | null} [args.linkUserId] User to link the identity to, for a link.
 * @returns {Promise<string>} State to send to the provider.
 */
export const startFlow = async (
  db,
  { provider, redirectUri, clientState, codeChallenge, linkUserId = null },
) => {
  const state = createRandomToken();

  await insertFlow(db, {
    state,
    provider,
    redirect_uri: redirectUri,
    client_state: clientState,
    code_challenge: codeChallenge,
    link_user_id: linkUserId,
    expires_at: Date.now() + FLOW_TTL,
  });

  return state;
};

/**
 * Get the provider a request to link an account on it is recorded with, so it can’t be taken as a
 * sign-in.
 * @param {string} provider Provider.
 * @returns {string} Provider of the flow.
 */
const getLinkFlowProvider = (provider) => `${provider}-link`;

/**
 * Record a request to link an account on a provider to a signed-in user. The popup that goes on to
 * the provider can’t carry the session, so it gets a short-lived reference to it instead.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string} args.provider Provider.
 * @param {string} args.userId User to link the account to.
 * @returns {Promise<string>} Reference to the request.
 */
export const startLinkFlow = async (db, { provider, userId }) => {
  const link = crypto.randomUUID();

  await insertFlow(db, {
    state: link,
    provider: getLinkFlowProvider(provider),
    redirect_uri: '',
    client_state: '',
    code_challenge: '',
    link_user_id: userId,
    expires_at: Date.now() + LINK_TTL,
  });

  return link;
};

/**
 * Take a sign-in in progress, which can only be done once.
 * @param {Database} db Database.
 * @param {string | undefined} state State.
 * @param {string} provider Expected provider.
 * @returns {Promise<AuthFlow | null>} Flow, if it exists and hasn’t expired.
 */
export const takeFlow = async (db, state, provider) => {
  if (!state) {
    return null;
  }

  // Taken whatever it turns out to be, so a state can’t be tried again
  const flow = await takeFlowRow(db, state);

  return flow?.provider === provider && flow.expires_at > Date.now() ? flow : null;
};

/**
 * Take a request to link an account on a provider, recorded with {@link startLinkFlow}, which can
 * only be done once.
 * @param {Database} db Database.
 * @param {string} link Reference to the request.
 * @param {string} provider Expected provider.
 * @returns {Promise<string | null>} ID of the user to link the account to, if the request exists
 * and hasn’t expired.
 */
export const takeLinkFlow = async (db, link, provider) =>
  (await takeFlow(db, link, getLinkFlowProvider(provider)))?.link_user_id ?? null;

/**
 * Issue a one-time code for a user who has signed in, bound to the PKCE challenge and the page to
 * return to.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string} args.userId User ID.
 * @param {string} args.codeChallenge PKCE challenge.
 * @param {string} args.redirectUri Page to return to.
 * @param {{ keys: DataKeys, link: PendingLink }} [args.pending] A GitHub account to link to the
 * user once the code is exchanged, with the keys to encrypt its tokens with.
 * @param {number} [args.ttl] How long the code can be exchanged, in milliseconds: a minute by
 * default, for a redirect, and longer for a link sent by email.
 * @param {string} [args.emailCode] Short code that can be typed instead, for a link sent by email,
 * as {@link createEmailCode} created it. Any other short code issued for the same PKCE challenge
 * goes, which only a browser asking for links to several people would reuse.
 * @returns {Promise<string>} Code.
 */
export const issueCode = async (
  db,
  { userId, codeChallenge, redirectUri, pending, ttl = CODE_TTL, emailCode },
) => {
  const code = createRandomToken();
  const codeHash = await sha256(code);

  if (emailCode) {
    await deleteEmailCodesByChallenge(db, codeChallenge);
  }

  await insertCode(db, {
    code_hash: codeHash,
    user_id: userId,
    code_challenge: codeChallenge,
    redirect_uri: redirectUri,
    expires_at: Date.now() + ttl,
    link_ciphertext: pending
      ? await encryptValue(pending.keys, JSON.stringify(pending.link), getPendingLinkAad(codeHash))
      : null,
    otp_hash: emailCode ? await hashEmailCode(codeHash, emailCode) : null,
  });

  return code;
};

/**
 * Exchange a one-time code, which only works once, before it expires, with the PKCE verifier of
 * its challenge and from the page it was issued for.
 * @param {Database} db Database.
 * @param {Record<string, any>} params Token request parameters.
 * @param {() => Promise<DataKeys>} getKeys Function that gets the keys to decrypt a pending link
 * with, only called for a link.
 * @returns {Promise<{ userId: string, link: PendingLink | null }>} ID of the user who signed in,
 * and the GitHub account to link to them, for a link.
 * @throws {HttpError} If the code can’t be exchanged.
 */
export const redeemCode = async (
  db,
  { code, code_verifier: verifier, redirect_uri: redirectUri },
  getKeys,
) => {
  const invalid = getInvalidGrantError();

  if (typeof code !== 'string' || typeof verifier !== 'string' || !code || !verifier) {
    throw invalid;
  }

  const codeHash = await sha256(code);
  // Taken whatever it turns out to be, so a code can’t be tried again
  const row = await takeCodeRow(db, codeHash);

  if (
    !row ||
    row.expires_at <= Date.now() ||
    row.redirect_uri !== redirectUri ||
    (await sha256(verifier)) !== row.code_challenge
  ) {
    throw invalid;
  }

  if (!row.link_ciphertext) {
    return { userId: row.user_id, link: null };
  }

  const link = await decryptValue(
    await getKeys(),
    row.link_ciphertext,
    getPendingLinkAad(codeHash),
  );

  // The data key has been replaced since, which only an admin does
  if (!link) {
    throw invalid;
  }

  return { userId: row.user_id, link: JSON.parse(link) };
};

/**
 * Exchange the short code of a link sent by email, typed instead of opening the link, which only
 * works with the PKCE verifier of the browser that asked for the link, from the page the link leads
 * to, before the link expires. A right guess, or the link, uses up both; the last wrong guess too.
 * @param {Database} db Database.
 * @param {Record<string, any>} params Token request parameters: `email_code`, `code_verifier` and
 * `redirect_uri`.
 * @returns {Promise<{ userId: string }>} ID of the user who signed in.
 * @throws {HttpError} If the code can’t be exchanged: `invalid_email_code` for a wrong guess while
 * there are more left, or `invalid_grant` for anything else.
 */
export const redeemEmailCode = async (
  db,
  { email_code: input, code_verifier: verifier, redirect_uri: redirectUri },
) => {
  const invalid = getInvalidGrantError();

  if (typeof input !== 'string' || typeof verifier !== 'string' || !verifier) {
    throw invalid;
  }

  // As it may be typed, e.g. with the hyphen the email shows it with
  const emailCode = input.replace(/[\s-]/g, '');

  if (!EMAIL_CODE_REGEX.test(emailCode)) {
    throw invalid;
  }

  // Counted before it’s checked, so concurrent guesses can’t go past the limit
  const row = await countCodeGuess(db, await sha256(verifier), MAX_EMAIL_CODE_ATTEMPTS);

  if (!row || row.expires_at <= Date.now() || row.redirect_uri !== redirectUri) {
    throw invalid;
  }

  if ((await hashEmailCode(row.code_hash, emailCode)) !== row.otp_hash) {
    if (/** @type {number} */ (row.otp_attempts) >= MAX_EMAIL_CODE_ATTEMPTS) {
      await takeCodeRow(db, row.code_hash);

      throw new WrongCodeGuessError(invalid.status, invalid.code, invalid.message);
    }

    throw new WrongCodeGuessError(400, 'invalid_email_code', 'The code is wrong.');
  }

  // Taken, so neither the short code nor the link works again. The link, or another guess, may
  // have taken it meanwhile
  if (!(await takeCodeRow(db, row.code_hash))) {
    throw invalid;
  }

  return { userId: row.user_id };
};

/**
 * Get the users a short code typed with a PKCE verifier would be checked for, to count wrong
 * guesses against them.
 * @param {Database} db Database.
 * @param {string} verifier PKCE verifier.
 * @returns {Promise<string[]>} User IDs: none without a code, and usually one.
 */
export const getEmailCodeUserIds = async (db, verifier) =>
  listEmailCodeUsers(db, await sha256(verifier));

/**
 * Get the error for a short code that is refused without being checked, the same as for any code
 * that can’t be exchanged.
 * @returns {HttpError} Error.
 */
export const getRefusedCodeError = () => getInvalidGrantError();

/**
 * Create a session for a user, as a signed token the `bearer` plugin accepts, like the one a
 * password sign-in returns.
 * @param {Auth} auth Better Auth instance.
 * @param {string} userId User ID.
 * @returns {Promise<{ session: any, token: string }>} Session and signed token.
 */
export const createSessionToken = async (auth, userId) => {
  const ctx = await auth.$context;
  const session = await ctx.internalAdapter.createSession(userId);

  const key = await crypto.subtle.importKey(
    'raw',
    toUtf8(ctx.secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );

  // Standard base64 with padding, as `better-call` signs cookies
  const signature = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, toUtf8(session.token)),
  ).toBase64();

  return { session, token: `${session.token}.${signature}` };
};

/**
 * Revoke a one-time code before it’s exchanged, e.g. one issued for a user who changed meanwhile.
 * @param {Database} db Database.
 * @param {string} code Code.
 * @returns {Promise<void>}
 */
export const revokeCode = async (db, code) => {
  await takeCodeRow(db, await sha256(code));
};

/**
 * Forget a user’s sign-ins in progress: the references to link a GitHub account to them, and the
 * one-time codes not exchanged yet. Once their sessions have been ended, e.g. after a password
 * change, none of these may start a new one.
 * @param {Database} db Database.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
export const forgetPendingFlows = async (db, userId) => {
  await deleteUserFlows(db, userId);
};
