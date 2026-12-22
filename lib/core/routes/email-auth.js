import { getRequestClientKey } from '../admin-secret.js';
import { logAudit } from '../audit.js';
import {
  createEmailCode,
  getEmailCodeUserIds,
  getRefusedCodeError,
  issueCode,
  revokeCode,
  validateFlowParams,
  WrongCodeGuessError,
} from '../auth/flows.js';
import { requireDataKeys } from '../auth/index.js';
import { findUserByEmail, findUserById, findUserByUsername, toPublicUser } from '../auth/users.js';
import { EmailError, getEmailErrorCode, getEmailTransport, sendEmail } from '../email.js';
import { readJson } from '../http/body.js';
import { HttpError } from '../http/errors.js';
import { consumeRateLimits } from '../rate-limit.js';
import { isEmailSignInOn } from '../sign-in.js';
import { MAX_EMAIL_LENGTH } from '../text.js';

/**
 * Signing in with a link sent by email. The CMS asks for a link with a PKCE challenge, like a
 * sign-in through a provider, and the link takes the user back to the CMS with a one-time code that
 * only the holder of the PKCE verifier can exchange for a session at `/v1/auth/token`. The link
 * therefore only works in the browser that asked for it: not for someone the email was forwarded
 * to, nor for a mail scanner that opens it. The email also carries a short code, which the user can
 * type into the page that asked for the link instead, e.g. when they read their email on another
 * device. It’s exchanged with the same verifier, so it only works in that browser too.
 * @import { Hono } from 'hono';
 * @import { AppEnv, Database, Platform } from '../../types.js';
 * @import { UserRow } from '../auth/users.js';
 * @import { EmailSender } from '../email.js';
 */

/**
 * How long a link sent by email works.
 */
const EMAIL_LINK_TTL = 15 * 60 * 1000;

/**
 * Rate limits on asking for a link: per client, and per username or email, whether or not there is
 * such a user, so the limits don’t tell. They slow down filling someone’s inbox.
 */
const EMAIL_LINK_LIMITS = { client: 30, login: 5, windowSeconds: 60 * 60 };

/**
 * Daily limit on the links sent to a user, which is only checked once a link is about to be sent,
 * so it never tells whether the user exists either. It protects the platform’s sending limits.
 */
const EMAIL_LINK_USER_LIMIT = { limit: 10, windowSeconds: 24 * 60 * 60 };

/**
 * Daily limit on the wrong guesses at the short codes of a user’s links, whichever link they’re for,
 * as anyone can ask for links to a user and guess at their codes. Once it’s reached, their short
 * codes are refused without being checked, right or wrong; the links themselves keep working.
 */
const EMAIL_CODE_USER_LIMIT = { limit: 5, windowSeconds: 24 * 60 * 60 };

/**
 * Longest username or email someone can ask for a link with: a username is far shorter than the
 * longest email.
 */
const MAX_LOGIN_LENGTH = MAX_EMAIL_LENGTH;

/**
 * Write the email with the link.
 * @param {object} args Arguments.
 * @param {UserRow} args.user User.
 * @param {string} args.url Link.
 * @param {string} args.emailCode Short code.
 * @param {string} args.host Host of the CMS.
 * @returns {{ subject: string, text: string }} Subject and body.
 */
const composeEmail = ({ user, url, emailCode, host }) => ({
  subject: `Sign in to the CMS at ${host}`,
  text: [
    `Hi ${user.name || user.username},`,
    '',
    `Use this link to sign in to the CMS at ${host} as ${user.username}:`,
    '',
    url,
    '',
    'Or enter this code on the sign-in page:',
    '',
    // Halved with a hyphen, like a temporary password, to make it easier to read and type
    emailCode.replace(/^(\d{4})/, '$1-'),
    '',
    'Open the link, or enter the code, in the browser you asked for it in. Either one works once, ' +
      `within ${EMAIL_LINK_TTL / 60 / 1000} minutes. Never give the code to anyone: nobody, not ` +
      'even an admin, needs it.',
    '',
    'If you didn’t ask to sign in, you can ignore this email: the link and the code don’t work in ' +
      'any other browser.',
    '',
  ].join('\n'),
});

/**
 * Check whether a user can be sent a link, and get the address to send it to.
 * @param {UserRow | null} user User.
 * @returns {string | null} Email, or `null` if they can’t: they’re disabled, have no email, or have
 * a temporary password to change first, which they can only do with the password.
 */
const getLinkAddress = (user) =>
  user && !user.banned && !user.mustChangePassword ? toPublicUser(user).email : null;

/**
 * Send a link to a user, if they can sign in with one. Runs in the background, after the response,
 * so neither the response nor how long it takes tells whether there is such a user. Any failure is
 * logged rather than thrown.
 * @param {object} args Arguments.
 * @param {Database} args.db Database.
 * @param {Platform} args.platform Platform services.
 * @param {any} args.env Platform bindings.
 * @param {{ mailer: import('../../types.js').Mailer, sender: EmailSender }} args.transport How to
 * send the email.
 * @param {string} args.login Username or email, lower-cased.
 * @param {{ redirectUri: string, clientState: string, codeChallenge: string }} args.params Checked
 * flow parameters.
 * @returns {Promise<void>}
 */
const sendEmailLink = async ({ db, platform, env, transport, login, params }) => {
  /** @type {UserRow | null} */
  let user = null;

  try {
    user = login.includes('@')
      ? await findUserByEmail(db, login)
      : await findUserByUsername(db, login);

    const email = getLinkAddress(user);

    if (!user || !email) {
      return;
    }

    // Not thrown, as this runs in the background, where nobody would get the error
    const { allowed } = await consumeRateLimits(
      platform,
      env,
      [{ key: `email_link:user:${user.id}`, ...EMAIL_LINK_USER_LIMIT }],
      { throwOnLimit: false },
    );

    if (!allowed) {
      return;
    }

    const { redirectUri, clientState, codeChallenge } = params;
    const emailCode = createEmailCode();

    const code = await issueCode(db, {
      userId: user.id,
      codeChallenge,
      redirectUri,
      ttl: EMAIL_LINK_TTL,
      emailCode,
    });

    // An admin may have changed the user meanwhile, e.g. their email, which deletes their codes,
    // but only those stored by then. Now that this one is, any later change deletes it too
    if (getLinkAddress(await findUserById(db, user.id)) !== email) {
      await revokeCode(db, code);

      return;
    }

    // The same parameters as the redirect after a sign-in through a provider
    const url = new URL(redirectUri);

    url.searchParams.set('code', code);
    url.searchParams.set('state', clientState);

    await sendEmail(transport, env, {
      to: email,
      ...composeEmail({ user, url: url.toString(), emailCode, host: url.host }),
    });
    // Anyone can ask for a link, so the user is its target rather than its actor
    await logAudit(db, { action: 'auth.email_link', target: user.id });
  } catch (error) {
    // The code, if any, stays until it expires: it’s useless without the verifier anyway
    await logAudit(db, {
      action: 'auth.email_link_failed',
      target: user?.id ?? null,
      meta: { error: getEmailErrorCode(error) },
    }).catch(() => undefined);

    if (!(error instanceof EmailError)) {
      // eslint-disable-next-line no-console
      console.error(error);
    }
  }
};

/**
 * Register the limit on wrong guesses at short codes, which wraps the token endpoint, so it has to
 * be registered before it.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerEmailCodeLimit = (app, platform) => {
  app.post('/v1/auth/token', async (c, next) => {
    const { grant_type: grantType, code_verifier: verifier } = await readJson(c);

    if (grantType !== 'email_code' || typeof verifier !== 'string') {
      await next();

      return;
    }

    const userIds = await getEmailCodeUserIds(c.get('db'), verifier);

    // Counted before the code is checked, so concurrent guesses can’t go past the limit, and taken
    // back unless the guess turns out to be wrong
    const { allowed, refund } = await consumeRateLimits(
      platform,
      c.env,
      userIds.map((userId) => ({ key: `email_code:user:${userId}`, ...EMAIL_CODE_USER_LIMIT })),
      { throwOnLimit: false },
    );

    if (!allowed) {
      throw getRefusedCodeError();
    }

    await next();

    if (!(c.error instanceof WrongCodeGuessError)) {
      await refund();
    }
  });
};

/**
 * Register signing in with a link sent by email.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerEmailAuthRoutes = (app, platform) => {
  // Ask for a link. The answer is the same whether or not there is such a user, or a link is sent
  app.post('/v1/auth/email-link', async (c) => {
    const db = c.get('db');
    const body = await readJson(c);

    const login =
      typeof body.login === 'string' ? body.login.trim().normalize('NFC').toLowerCase() : '';

    if (!login || login.length > MAX_LOGIN_LENGTH) {
      throw new HttpError(400, 'invalid_request', 'A username or an email address is required.');
    }

    // Whoever asks for a link holds the verifier, and chooses the page the code goes to in the
    // email, which the user opens unprompted, so it has to be the CMS page, as for any sign-in
    const params = await validateFlowParams(
      db,
      // Only strings, as a query string would have
      Object.fromEntries(Object.entries(body).filter(([, value]) => typeof value === 'string')),
    );

    const { windowSeconds } = EMAIL_LINK_LIMITS;

    await consumeRateLimits(platform, c.env, [
      {
        key: `email_link:client:${getRequestClientKey(c)}`,
        limit: EMAIL_LINK_LIMITS.client,
        windowSeconds,
      },
      { key: `email_link:login:${login}`, limit: EMAIL_LINK_LIMITS.login, windowSeconds },
    ]);

    // Turned off, or email can’t be sent, e.g. the binding was removed, the sender cleared or the
    // data key that decrypts the provider’s API key locked: the answer stays the same, and nothing
    // is sent. `/version` doesn’t offer the method meanwhile, so only a CMS page loaded before the
    // change asks
    const transport = (await isEmailSignInOn(db, c.get('gitProvider')))
      ? await getEmailTransport(db, platform, c.env, () => requireDataKeys(c)).catch(() => null)
      : null;

    if (transport) {
      const { env } = c;

      platform.runInBackground(env, () =>
        sendEmailLink({ db, platform, env, transport, login, params }),
      );
    }

    return c.json({ accepted: true }, 202);
  });
};
