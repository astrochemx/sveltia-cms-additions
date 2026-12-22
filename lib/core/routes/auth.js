import { APIError } from 'better-auth/api';

import { getRequestClientKey } from '../admin-secret.js';
import { auditRequest, logAudit } from '../audit.js';
import { createSessionToken, redeemCode, redeemEmailCode } from '../auth/flows.js';
import { getAuth, getInternalAdapter, requireDataKeys } from '../auth/index.js';
import { USERNAME_REGEX } from '../auth/options.js';
import { cutOffUser, loadSession, requireSession } from '../auth/session.js';
import {
  findUserById,
  getUserDisabledError,
  toPublicUser,
  validateName,
  validatePrehash,
} from '../auth/users.js';
import { getCommitAuthor } from '../commit-author.js';
import { getProviderNotSetUpError } from '../git-provider.js';
import { getGitToken, revokeGitTokensForRequest } from '../git-tokens.js';
import { readJson } from '../http/body.js';
import { getNothingToChangeError, HttpError } from '../http/errors.js';
import { createUserTokenRefresher } from '../provider-accounts.js';
import { consumeRateLimits } from '../rate-limit.js';
import { deleteSessionTickets } from '../store/locks.js';
import { hasPasswordAccount } from '../store/users.js';

import { completeProviderLink, recheckRuleMember } from './provider-auth.js';

/**
 * @import { Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Rate limits on sign-in: every attempt per client, and failed attempts per username, to slow down
 * guessing one account’s password from many addresses without locking out its owner after a few
 * successful sign-ins.
 */
const SIGN_IN_LIMITS = { client: 30, username: 10, windowSeconds: 600 };

/**
 * Rate limit on wrong current passwords when changing one, so a stolen session can’t be used to
 * guess the password, e.g. to try it on other services.
 */
const PASSWORD_CHANGE_LIMIT = { limit: 10, windowSeconds: 600 };

/**
 * Rate limit on changes of a password that succeed, as each one revokes the Git tokens, which on a
 * provider with shared tokens rotates them for everyone.
 */
const PASSWORD_CHANGED_LIMIT = { limit: 5, windowSeconds: 60 * 60 };

/**
 * Add how the CMS should author the user’s commits to a Git token.
 * @param {import('hono').Context<AppEnv>} c Hono context.
 * @param {ReturnType<typeof toPublicUser>} user User.
 * @param {Record<string, any>} git Git token.
 * @returns {Promise<Record<string, any>>} Git token, with the commit author for an installation
 * token.
 */
const withCommitAuthor = async (c, user, git) =>
  // Someone with their own token on the provider is the author of their commits anyway
  git.kind === 'installation'
    ? {
        ...git,
        commit_author: await getCommitAuthor(c.get('db'), user, new URL(c.req.url).hostname),
      }
    : git;

/**
 * Hand out a Git token for a user’s session, once someone a sign-up rule let in has been checked
 * against it again, with how the CMS should author the user’s commits.
 * @param {import('hono').Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {ReturnType<typeof toPublicUser>} user User.
 * @param {string} sessionId Session ID.
 * @returns {Promise<Record<string, any> | null>} Git token, or `null` if the provider isn’t set up.
 * @throws {HttpError} If the user no longer belongs to the organization of their sign-up rule, or
 * the data key is unavailable.
 */
const handOutGitToken = async (c, platform, user, sessionId) => {
  await recheckRuleMember(c, platform, user.id);

  const git = await getGitToken(c.get('db'), await requireDataKeys(c), c.get('gitProvider'), {
    userId: user.id,
    sessionId,
    role: user.role,
    refreshUserToken: createUserTokenRefresher({
      platform,
      env: c.env,
      db: c.get('db'),
      adminSecret: c.env.ADMIN_SECRET,
      provider: c.get('gitProvider'),
      userId: user.id,
    }),
    /**
     * Ask the platform to run the jobs by a time.
     * @param {number} at Time.
     * @returns {Promise<void>}
     */
    wakeAt: (at) => platform.scheduler.wakeAt(c.env, at),
  });

  return git && withCommitAuthor(c, user, git);
};

/**
 * Hand out a Git token with {@link handOutGitToken}, for a session that is good without one. A
 * stored token the provider no longer accepts fails for everyone with the role, admins included,
 * who have to be able to sign in to enter new ones.
 * @param {Parameters<typeof handOutGitToken>} args Arguments of {@link handOutGitToken}.
 * @returns {Promise<{ git: Record<string, any> | null, gitError?: string }>} Git token, or why
 * there is none if the provider rejected the stored token.
 * @throws {HttpError} If the token can’t be handed out for any other reason.
 */
const tryHandOutGitToken = async (...args) => {
  try {
    return { git: await handOutGitToken(...args) };
  } catch (error) {
    if (!(error instanceof HttpError && error.code === 'invalid_token')) {
      throw error;
    }

    return { git: null, gitError: error.code };
  }
};

/**
 * Register the sign-in, sign-out, session and password endpoints.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerAuthRoutes = (app, platform) => {
  app.post('/v1/auth/sign-in', async (c) => {
    const body = await readJson(c);
    const prehash = validatePrehash(body.prehash);

    // Don’t tell whether a malformed username exists; treat it like a wrong password
    const username = typeof body.username === 'string' ? body.username.trim().toLowerCase() : '';
    const { windowSeconds } = SIGN_IN_LIMITS;
    const clientKey = getRequestClientKey(c);
    // A malformed username can’t be anyone’s, so it gets no counter of its own, which would be
    // stored under whatever text the client sent
    const usernameKeys = USERNAME_REGEX.test(username) ? [`sign_in:username:${username}`] : [];

    const { refund } = await consumeRateLimits(platform, c.env, [
      { key: `sign_in:client:${clientKey}`, limit: SIGN_IN_LIMITS.client, windowSeconds },
      ...usernameKeys.map((key) => ({ key, limit: SIGN_IN_LIMITS.username, windowSeconds })),
    ]);

    const auth = await getAuth(c, platform);
    /** @type {{ headers: Headers, response: { user: any } }} */
    let result;

    try {
      result = /** @type {any} */ (
        await auth.api.signInUsername({
          body: { username, password: prehash },
          returnHeaders: true,
        })
      );
    } catch (error) {
      if (error instanceof APIError) {
        if (error.status === 'FORBIDDEN') {
          throw getUserDisabledError();
        }

        throw new HttpError(401, 'invalid_credentials', 'The username or password is wrong.');
      }

      throw error;
    }

    // Only failed attempts count against the username
    await refund(usernameKeys);

    const { headers, response } = result;
    const user = await (await auth.$context).internalAdapter.findUserById(response.user.id);

    await logAudit(c.get('db'), { action: 'auth.sign_in', actorId: response.user.id });

    return c.json({
      session_token: headers.get('set-auth-token'),
      user: toPublicUser(/** @type {any} */ (user)),
    });
  });

  app.post(
    '/v1/auth/sign-out',
    requireSession(platform, { allowPasswordChange: true }),
    async (c) => {
      const session = c.get('session');

      await (await getInternalAdapter(c, platform)).deleteSession(session.token);
      // Its open tabs would otherwise go on hearing everything, and taking locks. Before the tokens,
      // which can’t be revoked while the data key is locked
      await deleteSessionTickets(c.get('db'), session.id);
      await platform.realtime?.disconnectSession(c.env, session.id);
      await revokeGitTokensForRequest(c, platform, await requireDataKeys(c), {
        sessionId: session.id,
      });

      return c.json({ signed_out: true });
    },
  );

  // The current user, with a Git token for the site’s repository. The CMS calls this again to
  // get a new token before the current one expires.
  app.get(
    '/v1/auth/session',
    requireSession(platform, { allowPasswordChange: true }),
    async (c) => {
      const user = toPublicUser(c.get('user'));
      // Someone who only signs in with the provider has no password to change
      const hasPassword = await hasPasswordAccount(c.get('db'), user.id);

      const { git, gitError } = user.must_change_password
        ? { git: null, gitError: undefined }
        : await tryHandOutGitToken(c, platform, user, c.get('session').id);

      return c.json({
        user: { ...user, has_password: hasPassword },
        git,
        ...(gitError ? { git_error: gitError } : {}),
      });
    },
  );

  // OAuth-style token endpoint. The refresh token grant exchanges the session token for a Git
  // token, so the CMS’s existing refresh-on-401 code gets a new one when the current one expires or
  // is revoked; the session token stays the same. The authorization code grant ends a sign-in
  // through a provider, with PKCE, and starts a session. Either way the Git token is the access
  // token and the session token the refresh token, which is how the CMS stores them. A code grant
  // still starts the session, without an access token, if the provider rejects the stored token
  app.post('/v1/auth/token', async (c) => {
    const body = await readJson(c);
    const db = c.get('db');
    /** @type {{ session: any, user: any }} */
    let current;
    /** @type {string} */
    let sessionToken;

    if (body.grant_type === 'refresh_token' && typeof body.refresh_token === 'string') {
      sessionToken = body.refresh_token;
      current = await loadSession(c, platform, `Bearer ${sessionToken}`);
    } else if (body.grant_type === 'authorization_code' || body.grant_type === 'email_code') {
      /** @type {string} */
      let userId;

      if (body.grant_type === 'email_code') {
        // The short code of a link sent by email, typed instead of opening the link
        ({ userId } = await redeemEmailCode(db, body));
      } else {
        const redeemed = await redeemCode(db, body, () => requireDataKeys(c));

        ({ userId } = redeemed);

        // An account on the provider is only linked now, by the CMS that asked for it
        if (redeemed.link) {
          await completeProviderLink(c, platform, await requireDataKeys(c), userId, redeemed.link);
        }
      }

      // The user may have been disabled since the code was issued
      const user = await findUserById(db, userId);

      if (!user || user.banned) {
        throw getUserDisabledError();
      }

      const auth = await getAuth(c, platform);
      const created = await createSessionToken(auth, userId);

      sessionToken = created.token;

      try {
        current = await loadSession(c, platform, `Bearer ${sessionToken}`);
      } catch (error) {
        // Not a session anyone can use, e.g. as an admin has just reset the password
        await (await auth.$context).internalAdapter.deleteSession(created.session.token);

        throw error;
      }
    } else {
      throw new HttpError(
        400,
        'unsupported_grant_type',
        'Only the refresh token, authorization code and email code grants work here.',
      );
    }

    const publicUser = toPublicUser(current.user);

    const args = /** @type {const} */ ([c, platform, publicUser, current.session.id]);
    // As for the session endpoint: the code is used up, and an admin needs the session to enter
    // new tokens. A refresh, which has one already, fails instead
    const { git, gitError } =
      body.grant_type === 'refresh_token'
        ? { git: await handOutGitToken(...args), gitError: undefined }
        : await tryHandOutGitToken(...args);

    if (gitError) {
      return c.json({
        // Present, as the CMS’s sign-in popup expects the field
        access_token: null,
        refresh_token: sessionToken,
        token_type: 'bearer',
        user: publicUser,
        git: null,
        git_error: gitError,
      });
    }

    if (!git) {
      throw getProviderNotSetUpError(c.get('gitProvider'));
    }

    return c.json({
      access_token: git.token,
      refresh_token: sessionToken,
      token_type: 'bearer',
      expires_in: Math.floor((new Date(git.expires_at).getTime() - Date.now()) / 1000),
      user: publicUser,
      git,
    });
  });

  // Change your own password. All sessions end, and a new one is returned for the current client
  app.post(
    '/v1/auth/password',
    requireSession(platform, { allowPasswordChange: true }),
    async (c) => {
      const body = await readJson(c);
      const currentPrehash = validatePrehash(body.current_prehash);
      const newPrehash = validatePrehash(body.new_prehash);
      const user = c.get('user');

      if (currentPrehash === newPrehash) {
        throw new HttpError(400, 'same_password', 'Choose a password you haven’t used just now.');
      }

      const wrongKey = `password_change:user:${user.id}`;
      const changedKey = `password_changed:user:${user.id}`;

      // Both counted before the change, and each taken back once it turns out not to apply
      const { refund } = await consumeRateLimits(platform, c.env, [
        { key: wrongKey, ...PASSWORD_CHANGE_LIMIT },
        { key: changedKey, ...PASSWORD_CHANGED_LIMIT },
      ]);

      const auth = await getAuth(c, platform);
      /** @type {{ headers: Headers }} */
      let result;

      try {
        result = /** @type {any} */ (
          await auth.api.changePassword({
            body: {
              currentPassword: currentPrehash,
              newPassword: newPrehash,
              revokeOtherSessions: true,
            },
            headers: new Headers({
              authorization: /** @type {string} */ (c.req.header('authorization')),
            }),
            returnHeaders: true,
          })
        );
      } catch (error) {
        if (error instanceof APIError) {
          // Someone who only signs in with the Git provider has no password, rather than a wrong
          // one
          if (!(await hasPasswordAccount(c.get('db'), user.id))) {
            await refund();

            throw new HttpError(409, 'no_password', 'This account has no password to change.');
          }

          await refund([changedKey]);

          throw new HttpError(400, 'wrong_password', 'The current password is wrong.');
        }

        await refund([changedKey]);

        throw error;
      }

      // Only wrong passwords count against their limit
      await refund([wrongKey]);
      await (
        await auth.$context
      ).internalAdapter.updateUser(user.id, { mustChangePassword: false });
      // The other sessions have ended; so do the links and tabs they may have started. Someone who
      // still had a temporary password was never handed a token, which spares a provider with
      // stored tokens rotating them for every new user
      await cutOffUser(c, platform, user.id, {
        sessions: false,
        tokens: toPublicUser(user).must_change_password ? 'none' : 'all',
      });
      await auditRequest(c, { action: 'auth.password_change' });

      return c.json({ session_token: result.headers.get('set-auth-token') });
    },
  );

  // Change your own name, which is how you appear in the CMS and on your commits; a temporary
  // password has to be replaced first. The email is left to admins: it’s the commit author email,
  // which GitHub links to whoever owns the address, so anyone could pass their commits off as
  // someone else’s
  app.patch('/v1/auth/profile', requireSession(platform), async (c) => {
    const body = await readJson(c);
    const user = c.get('user');

    if ('email' in body) {
      throw new HttpError(403, 'forbidden', 'Only admins can change the email address.');
    }

    if (!('name' in body)) {
      throw getNothingToChangeError();
    }

    const updated = await (
      await getInternalAdapter(c, platform)
    ).updateUser(user.id, { name: validateName(body.name) });

    await auditRequest(c, {
      action: 'auth.profile_update',
      target: user.id,
      meta: { fields: ['name'] },
    });

    return c.json({ user: toPublicUser(/** @type {any} */ ({ ...user, ...updated })) });
  });
};
