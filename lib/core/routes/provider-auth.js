import { deleteCookie, getCookie, setCookie } from 'hono/cookie';

import { getRequestClientKey } from '../admin-secret.js';
import { logAudit } from '../audit.js';
import {
  assertReturnPage,
  FLOW_TTL,
  issueCode,
  startFlow,
  startLinkFlow,
  takeFlow,
  takeLinkFlow,
  validateFlowParams,
} from '../auth/flows.js';
import { getAuth, getInternalAdapter, requireDataKeys } from '../auth/index.js';
import { cutOffUser, requireSession } from '../auth/session.js';
import {
  claimProviderAccountForNewUser,
  createUser,
  findUserById,
  findUserByUsername,
  getUserDisabledError,
} from '../auth/users.js';
import { timingSafeEqualStrings } from '../crypto/compare.js';
import { sha256Base64Url } from '../crypto/encoding.js';
import { getErrorCode } from '../git-provider.js';
import { revokeGitTokensForRequest } from '../git-tokens.js';
import { HttpError } from '../http/errors.js';
import { claimProviderAccount, storeUserTokens } from '../provider-accounts.js';
import { consumeRateLimits } from '../rate-limit.js';
import { checkRuleMember, checkRuleMembership } from '../rule-membership.js';
import { isSignUpPaused } from '../settings.js';
import { canProviderSignIn, getSignInMethods, getSignUpRules } from '../sign-in.js';
import { findProviderAccountRow, updateProviderLogin } from '../store/provider-accounts.js';
import {
  deletePasswordAccount,
  findUserRuleId,
  insertRuleMember,
  touchRuleMember,
  updateUserAccessUnlessLastAdmin,
} from '../store/users.js';
import { toSingleLineName } from '../text.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Database, Platform } from '../../types.js';
 * @import { SignUpRule } from '../sign-in.js';
 * @import { ProviderConnection, ProviderUser, UserTokens } from '../git-provider.js';
 * @import { AuthFlow, PendingLink } from '../auth/flows.js';
 * @import { DataKeys } from '../crypto/data-key.js';
 * @import { ProviderAccount } from '../store/provider-accounts.js';
 */

/**
 * The user someone signs in as with the provider, or the error to send them back to the CMS with.
 * @typedef {{ user: any } | { error: string }} SignInOutcome
 */

/**
 * Rate limit on starting a sign-in through a provider, per client.
 */
const START_LIMIT = { limit: 30, windowSeconds: 600 };

/**
 * Get the connection to the site’s provider, if signing in with it is turned on and it’s set up.
 * @param {Context<AppEnv>} c Hono context.
 * @returns {Promise<ProviderConnection>} Connection.
 * @throws {HttpError} If signing in with the provider isn’t available.
 */
const requireProviderSignIn = async (c) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');
  const [methods, canSignIn, connection] = await Promise.all([
    getSignInMethods(db, provider),
    canProviderSignIn(db, provider),
    provider.connect(db, await requireDataKeys(c)),
  ]);

  // The provider may not be able to sign people in over the connection, e.g. Gitea without an
  // OAuth application, whatever the setting says
  if (!methods[provider.id] || !canSignIn || !connection) {
    throw new HttpError(403, 'method_disabled', 'Signing in with this provider is turned off.');
  }

  return connection;
};

/**
 * Make sure a request is for the site’s provider, as the routes name it.
 * @param {Context<AppEnv>} c Hono context.
 * @throws {HttpError} If it’s for another provider.
 */
const assertSiteProvider = (c) => {
  if (c.req.param('provider') !== c.get('gitProvider').id) {
    throw new HttpError(404, 'not_found', 'The site doesn’t use this provider.');
  }
};

/**
 * Get the URL the provider sends people back to after they authorize the service, which has to be
 * the same when the code is exchanged.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @returns {string} URL.
 */
const getCallbackUrl = (c, platform) =>
  `${platform.getBaseURL(c.req.raw)}/v1/auth/callback/${c.get('gitProvider').id}`;

/**
 * Get the cookie that ties a sign-in to the browser that started it: it holds a hash of the state
 * sent to the provider, which the callback has to come with. Otherwise someone could start a sign-in
 * and send the provider’s authorization page to someone else, whose callback would then run as them.
 * The name includes the start of the hash, so each sign-in has a cookie of its own: one started in
 * another tab doesn’t replace it, and a stale callback doesn’t clear it. Those left unused expire.
 * It’s only sent to the callback, on the path the service is reached at, e.g. under a tenant’s
 * prefix, so it can’t have the `__Host-` prefix. The popup itself goes to both ends, not a script in
 * it, which `SameSite=Lax` allows.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string} state State sent to the provider.
 * @returns {Promise<{ name: string, value: string,
 * options: import('hono/utils/cookie').CookieOptions }>} Name, value and options.
 */
const getStateCookie = async (c, platform, state) => {
  const hash = await sha256Base64Url(state);

  return {
    name: `__Secure-additions_state_${c.get('gitProvider').id}_${hash.slice(0, 16)}`,
    value: hash,
    options: {
      path: new URL(getCallbackUrl(c, platform)).pathname,
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
    },
  };
};

/**
 * Make a username from a username on the provider, unique among the users.
 * @param {Database} db Database.
 * @param {string} login Username on the provider.
 * @returns {Promise<string>} Username.
 */
const createUsername = async (db, login) => {
  const base = login
    .toLowerCase()
    .replace(/[^a-z\d._-]/g, '-')
    .padEnd(3, '-')
    .slice(0, 26);

  for (let index = 1; ; index += 1) {
    const username = index === 1 ? base : `${base}-${index}`;

    // eslint-disable-next-line no-await-in-loop
    if (!(await findUserByUsername(db, username))) {
      return username;
    }
  }
};

/**
 * Disable someone a sign-up rule let in who no longer belongs to the organization, ending their
 * access, unless they are the last admin who can sign in: then their account stays as it is.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 */
const disableLapsedMember = async (c, platform, userId) => {
  const db = c.get('db');

  if (!(await updateUserAccessUnlessLastAdmin(db, userId, { banned: true }))) {
    return;
  }

  await cutOffUser(c, platform, userId);
  await logAudit(db, { action: 'user.rule_disable', target: userId });
};

/**
 * Find the first sign-up rule whose group someone without an account belongs to.
 * @param {ProviderConnection} connection Connection to the provider.
 * @param {SignUpRule[]} rules The site’s sign-up rules.
 * @param {string} login Their username on the provider.
 * @returns {Promise<{ rule?: SignUpRule, unknown: boolean }>} The rule, if any, and whether the
 * provider couldn’t tell for one of the rules checked, e.g. while it’s down.
 */
const findMatchingRule = async (connection, rules, login) => {
  let unknown = false;

  // eslint-disable-next-line no-restricted-syntax
  for (const rule of rules) {
    // eslint-disable-next-line no-await-in-loop
    const isMember = await connection.isGroupMember(rule.org, login);

    if (isMember) {
      return { rule, unknown };
    }

    unknown ||= isMember === null;
  }

  return { unknown };
};

/**
 * Check again, at most every hour, that someone a sign-up rule let in still belongs to the
 * organization, when they keep using a session without signing in with the provider again.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {string} userId User ID.
 * @returns {Promise<void>}
 * @throws {HttpError} If they no longer belong to it, and have been disabled.
 */
export const recheckRuleMember = async (c, platform, userId) => {
  const db = c.get('db');
  const membership = await checkRuleMember(db, c.get('gitProvider'), userId, () =>
    requireDataKeys(c),
  );

  // If the provider couldn’t tell, it’s checked again next time
  if (membership !== 'lapsed') {
    return;
  }

  await disableLapsedMember(c, platform, userId);

  if ((await findUserById(db, userId))?.banned) {
    throw getUserDisabledError();
  }

  // Kept as the last admin: checked again in an hour, not at every request
  await touchRuleMember(db, userId);
};

/**
 * Let a user sign in with their account on the provider from now on: an admin’s temporary password
 * stops working, the username there is kept current and their own tokens are stored.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {{ id: string, mustChangePassword?: boolean }} user User.
 * @param {{ login: string, tokens: UserTokens }} identity Username on the provider and tokens.
 * @returns {Promise<void>}
 */
const adoptProviderIdentity = async (c, platform, keys, user, { login, tokens }) => {
  const db = c.get('db');
  const { id: provider } = c.get('gitProvider');

  // A temporary password an admin made up was only a way in: someone who has signed in with the
  // provider doesn’t need it, and it shouldn’t keep working as the admin knows it
  if (user.mustChangePassword) {
    const internalAdapter = await getInternalAdapter(c, platform);

    await deletePasswordAccount(db, user.id);
    await internalAdapter.updateUser(user.id, { mustChangePassword: false });
  }

  // Keep the username current, as it can change on the provider
  await updateProviderLogin(db, provider, user.id, login);
  await storeUserTokens(db, keys, provider, user.id, tokens);
};

/**
 * Link an account on the provider to a user, once the CMS that asked for the link has exchanged
 * its code.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} userId User ID.
 * @param {PendingLink} link Account on the provider and tokens.
 * @returns {Promise<void>}
 * @throws {HttpError} When the user can no longer sign in, or someone else has the account now.
 */
export const completeProviderLink = async (c, platform, keys, userId, link) => {
  const db = c.get('db');
  const { id: provider } = c.get('gitProvider');
  // A link made before the providers were generalized names the account by its GitHub ID
  const externalId = link.externalId ?? /** @type {any} */ (link).githubId;
  const user = await findUserById(db, userId);

  if (!user || user.banned) {
    throw getUserDisabledError('This user can’t sign in.');
  }

  const previous = await findProviderAccountRow(db, provider, { userId });

  await claimProviderAccount(db, c.get('gitProvider'), { userId, externalId, login: link.login });

  // The account the user had until now, whose own token mustn’t be handed out any more
  if (previous && previous.external_id !== externalId) {
    await revokeGitTokensForRequest(c, platform, keys, { userId, kind: 'user' });
  }

  await adoptProviderIdentity(c, platform, keys, user, link);
  await logAudit(db, { action: 'auth.link', actorId: userId, meta: { [provider]: link.login } });
};

/**
 * Prepare linking an account on the provider to the user who asked for it, with a one-time code for
 * the CMS that started the link. Nothing is linked yet: whoever authorized on the provider may not
 * be the user who asked for the link, e.g. someone sent a link URL by them. The link is made when
 * the code is exchanged, which only the CMS that started it can do, as it holds the PKCE verifier.
 * @param {Context<AppEnv>} c Hono context.
 * @param {AuthFlow} flow The link in progress.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {PendingLink} link Account on the provider and tokens.
 * @returns {Promise<Record<string, string>>} Query parameters to send the user back to the CMS
 * with: the code, or an error.
 */
const prepareProviderLink = async (c, flow, keys, link) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');
  const user = await findUserById(db, /** @type {string} */ (flow.link_user_id));

  if (!user || user.banned) {
    return { error: 'user_disabled' };
  }

  const owner = await findProviderAccountRow(db, provider.id, { externalId: link.externalId });

  if (owner && owner.user_id !== user.id) {
    return { error: getErrorCode(provider, 'provider_account_taken') };
  }

  return {
    code: await issueCode(db, {
      userId: user.id,
      codeChallenge: flow.code_challenge,
      redirectUri: flow.redirect_uri,
      pending: { keys, link },
    }),
  };
};

/**
 * Get the user an account on the provider signs in to. Someone a sign-up rule let in is checked
 * against it again, until an admin adopts them.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {ProviderConnection} connection Connection to the provider.
 * @param {SignUpRule[]} rules The site’s sign-up rules.
 * @param {ProviderAccount} account Account on the provider.
 * @param {string} login Username on the provider.
 * @returns {Promise<SignInOutcome>} User, or error.
 */
const signInExistingAccount = async (c, platform, connection, rules, account, login) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');
  /** @type {any} */
  const user = await findUserById(db, account.user_id);
  const ruleId = await findUserRuleId(db, account.user_id);

  if (ruleId && !user.banned) {
    const membership = await checkRuleMembership(connection, rules, ruleId, login);

    // The provider couldn’t tell: this sign-in fails, but the account stays as it is
    if (membership === 'unknown') {
      return { error: getErrorCode(provider, 'provider_error') };
    }

    if (membership === 'lapsed') {
      await disableLapsedMember(c, platform, user.id);

      return { error: 'not_invited' };
    }

    await touchRuleMember(db, user.id);
  }

  return { user };
};

/**
 * Create an account for someone without one, if a sign-up rule lets them in.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform.
 * @param {ProviderConnection} connection Connection to the provider.
 * @param {SignUpRule[]} rules The site’s sign-up rules.
 * @param {ProviderUser} providerUser User on the provider.
 * @returns {Promise<SignInOutcome>} User, or error.
 */
const signUpByRule = async (c, platform, connection, rules, providerUser) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');
  const { id: externalId, login } = providerUser;

  // After a re-key, which unlinks every account, until an admin has linked users again: someone
  // whose account was disabled would otherwise get a new one
  if (await isSignUpPaused(db)) {
    return { error: 'not_invited' };
  }

  const { rule, unknown } = await findMatchingRule(connection, rules, login);

  // Someone the provider couldn’t check is told so, rather than that they aren’t invited
  if (!rule) {
    return { error: unknown ? getErrorCode(provider, 'provider_error') : 'not_invited' };
  }

  const auth = await getAuth(c, platform);

  const user = await createUser(auth, {
    username: await createUsername(db, login),
    // The user API allows 100 characters, without line breaks; a provider may allow more, and
    // whatever it likes. A name goes into commit messages, so it’s cleaned like a commit author
    name:
      toSingleLineName(providerUser.name ?? '')
        .slice(0, 100)
        .trim() || login,
    role: rule.role,
    mustChangePassword: false,
  });

  try {
    // Another sign-in of the same person may have got there first: the account just made goes
    await claimProviderAccountForNewUser(auth, db, provider, {
      userId: user.id,
      externalId,
      login,
    });
  } catch (error) {
    if (error instanceof HttpError) {
      return { error: error.code };
    }

    throw error;
  }

  await insertRuleMember(db, user.id, rule.id);
  await logAudit(db, {
    action: 'user.rule_create',
    target: user.id,
    meta: { rule: rule.id, provider: provider.id, [provider.id]: login },
  });

  return { user };
};

/**
 * Register signing in with the site’s Git provider: the start of the flow, linking an existing
 * account, and the provider’s callback, which sends the user back to the CMS with a one-time code.
 * The paths name the provider, e.g. `/v1/auth/start/github`.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerProviderAuthRoutes = (app, platform) => {
  // The CMS’s auth popup comes here with its PKCE parameters, and goes on to the provider
  app.get('/v1/auth/start/:provider', async (c) => {
    assertSiteProvider(c);

    const db = c.get('db');
    const provider = c.get('gitProvider');

    // Anyone can start a sign-in, which stores a record until it expires
    await consumeRateLimits(platform, c.env, [
      { key: `auth_start:client:${getRequestClientKey(c)}`, ...START_LIMIT },
    ]);

    const connection = await requireProviderSignIn(c);
    const params = await validateFlowParams(db, c.req.query());
    const link = c.req.query('link');
    /** @type {string | null} */
    let linkUserId = null;

    if (link) {
      linkUserId = await takeLinkFlow(db, link, provider.id);

      if (!linkUserId) {
        throw new HttpError(400, 'invalid_state', 'This link has expired. Try again.');
      }
    }

    const state = await startFlow(db, { provider: provider.id, ...params, linkUserId });
    const { name, value, options } = await getStateCookie(c, platform, state);

    setCookie(c, name, value, { ...options, maxAge: FLOW_TTL / 1000 });

    return c.redirect(
      connection.signIn.getAuthorizeUrl({ redirectUri: getCallbackUrl(c, platform), state }),
      302,
    );
  });

  // Prepare linking an account on the provider to the signed-in user. The popup can’t carry the
  // session, so it gets a short-lived reference to it instead
  app.post('/v1/auth/link/:provider', requireSession(platform), async (c) => {
    assertSiteProvider(c);
    await requireProviderSignIn(c);

    const link = await startLinkFlow(c.get('db'), {
      provider: c.get('gitProvider').id,
      userId: c.get('user').id,
    });

    return c.json({ link });
  });

  /**
   * Clear the state cookie of the sign-in the callback is for with whatever it answers, an error
   * included, as that sign-in is over either way.
   * @param {Context<AppEnv>} c Hono context.
   * @param {() => Promise<void>} next Next handler.
   * @returns {Promise<void>}
   */
  const clearStateCookie = async (c, next) => {
    await next();

    const state = c.req.query('state');

    if (state) {
      const { name, options } = await getStateCookie(c, platform, state);

      deleteCookie(c, name, options);
    }
  };

  app.get('/v1/auth/callback/:provider', clearStateCookie, async (c) => {
    assertSiteProvider(c);

    const db = c.get('db');
    const provider = c.get('gitProvider');
    const flow = await takeFlow(db, c.req.query('state'), provider.id);

    if (!flow) {
      throw new HttpError(400, 'invalid_state', 'This sign-in has expired. Start again.');
    }

    // Checked again, as an admin may have removed the domain or saved the settings from another
    // CMS page since the sign-in started. Refused without going back, as the page isn’t trusted
    await assertReturnPage(db, flow.redirect_uri);

    /**
     * Send the user back to the CMS.
     * @param {Record<string, string>} params Query parameters.
     * @returns {Response} Redirect.
     */
    const back = (params) => {
      const url = new URL(flow.redirect_uri);

      Object.entries({ ...params, state: flow.client_state }).forEach(([key, value]) => {
        url.searchParams.set(key, value);
      });

      return c.redirect(url.toString(), 302);
    };

    // Before anything is done as whoever authorized on the provider: this has to be the browser the
    // sign-in was started in
    const cookie = await getStateCookie(c, platform, flow.state);
    const isSameBrowser = await timingSafeEqualStrings(
      getCookie(c, cookie.name) ?? '',
      cookie.value,
    );
    const code = c.req.query('code');

    if (!isSameBrowser || !code) {
      return back({ error: 'access_denied' });
    }

    // An admin may have turned signing in with the provider off since the sign-in started, or
    // removed what it needs, e.g. Gitea’s OAuth application
    if (
      !(await getSignInMethods(db, provider))[provider.id] ||
      !(await canProviderSignIn(db, provider))
    ) {
      return back({ error: 'method_disabled' });
    }

    const keys = await requireDataKeys(c);
    const connection = await provider.connect(db, keys);

    if (!connection) {
      return back({ error: 'not_set_up' });
    }

    /** @type {UserTokens} */
    let tokens;
    /** @type {ProviderUser} */
    let providerUser;

    try {
      tokens = await connection.signIn.exchangeCode({
        code,
        redirectUri: getCallbackUrl(c, platform),
      });
      providerUser = await connection.signIn.getUser(tokens.accessToken);
    } catch {
      return back({ error: getErrorCode(provider, 'provider_error') });
    }

    const { id: externalId, login } = providerUser;

    if (flow.link_user_id) {
      return back(await prepareProviderLink(c, flow, keys, { externalId, login, tokens }));
    }

    const account = await findProviderAccountRow(db, provider.id, { externalId });
    const rules = await getSignUpRules(db, provider);

    const outcome = account
      ? await signInExistingAccount(c, platform, connection, rules, account, login)
      : await signUpByRule(c, platform, connection, rules, providerUser);

    if ('error' in outcome) {
      return back({ error: outcome.error });
    }

    const { user } = outcome;

    if (!user || user.banned) {
      return back({ error: 'user_disabled' });
    }

    await adoptProviderIdentity(c, platform, keys, user, { login, tokens });
    await logAudit(db, { action: 'auth.sign_in', actorId: user.id, meta: { method: provider.id } });

    return back({
      code: await issueCode(db, {
        userId: user.id,
        codeChallenge: flow.code_challenge,
        redirectUri: flow.redirect_uri,
      }),
    });
  });
};
