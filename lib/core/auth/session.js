import { revokeGitTokensForRequest } from '../git-tokens.js';
import { HttpError } from '../http/errors.js';
import { deleteUserTickets } from '../store/locks.js';
import { deletePresenceRows } from '../store/presence.js';

import { forgetPendingFlows } from './flows.js';
import { canEdit, isSessionAlive } from './options.js';
import { getUserDisabledError } from './users.js';

import { getAuth, getInternalAdapter, requireDataKeys } from './index.js';

/**
 * @import { Context, Hono, MiddlewareHandler } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 */

/**
 * Load and check the session for an `Authorization: Bearer <token>` header value.
 * @param {import('hono').Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string | undefined} authorization `Authorization` header value.
 * @param {object} [options] Options.
 * @param {'admin'} [options.role] Role the user must have.
 * @param {boolean} [options.allowPasswordChange] Whether a user who must change their password is
 * accepted.
 * @returns {Promise<{ session: any, user: any }>} Session and user.
 * @throws {HttpError} If the session is missing, invalid or expired, or the user may not proceed.
 */
export const loadSession = async (
  c,
  platform,
  authorization,
  { role, allowPasswordChange = false } = {},
) => {
  if (!authorization?.startsWith('Bearer ')) {
    throw new HttpError(401, 'unauthenticated', 'Sign in first.');
  }

  const auth = await getAuth(c, platform);
  const result = await auth.api.getSession({ headers: new Headers({ authorization }) });

  if (!result) {
    throw new HttpError(401, 'unauthenticated', 'The session has expired. Sign in again.');
  }

  const { session, user } = /** @type {{ session: any, user: any }} */ (result);

  // Better Auth extends a session as long as it’s used; end it after a fixed time regardless
  if (!isSessionAlive(session)) {
    await (await auth.$context).internalAdapter.deleteSession(session.token);

    throw new HttpError(401, 'unauthenticated', 'The session has expired. Sign in again.');
  }

  if (user.banned) {
    throw getUserDisabledError();
  }

  if (user.mustChangePassword && !allowPasswordChange) {
    throw new HttpError(403, 'password_change_required', 'Change your password first.');
  }

  if (role && user.role !== role) {
    throw new HttpError(403, 'forbidden', 'Only admins can do this.');
  }

  return { session, user };
};

/**
 * Create a middleware that requires a valid session, sent as `Authorization: Bearer <token>`, and
 * makes the user and session available as `c.get('user')` and `c.get('session')`.
 * @param {Platform} platform Platform services.
 * @param {object} [options] Options for {@link loadSession}.
 * @param {'admin'} [options.role] Role the user must have.
 * @param {boolean} [options.allowPasswordChange] Whether a user who must change their password may
 * use the endpoint. Only sign-out, the session and the password change itself allow it.
 * @returns {MiddlewareHandler<AppEnv>} Middleware.
 */
export const requireSession = (platform, options) => async (c, next) => {
  const { session, user } = await loadSession(c, platform, c.req.header('authorization'), options);

  c.set('session', session);
  c.set('user', user);

  await next();
};

/**
 * Require a valid session, with {@link requireSession}, for every endpoint under a path, and the
 * path itself.
 * @param {Hono<AppEnv>} app App.
 * @param {string} prefix Path, e.g. `/v1/users`.
 * @param {Platform} platform Platform services.
 * @param {object} [options] Options for {@link loadSession}.
 * @param {'admin'} [options.role] Role the user must have.
 */
export const requireSessionUnder = (app, prefix, platform, options) => {
  const middleware = requireSession(platform, options);

  app.use(prefix, middleware);
  app.use(`${prefix}/*`, middleware);
};

/**
 * Middleware that makes sure the signed-in user can change content, which an editor or an admin
 * can, but a viewer can’t, nor anyone whose role is unknown, who counts as one. Their session has
 * been checked already, by {@link requireSession}.
 * @type {MiddlewareHandler<AppEnv>}
 * @throws {HttpError} If they’re neither an editor nor an admin.
 */
export const requireEditor = async (c, next) => {
  if (!canEdit(c.get('user').role)) {
    throw new HttpError(403, 'forbidden', 'Viewers can’t change content.');
  }

  await next();
};

/**
 * End a user’s access everywhere: their sessions, but for the one to keep, e.g. the current one
 * after a password change, their sign-ins in progress, and their CMS tabs’ connections, which carry
 * the role they were opened with.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string} userId User ID.
 * @param {object} [options] Options.
 * @param {boolean} [options.sessions] Whether to end their sessions. A role change keeps them, and a
 * password change has ended the others already.
 * @returns {Promise<void>}
 */
export const endUserAccess = async (c, platform, userId, { sessions = true } = {}) => {
  if (sessions) {
    await (await getInternalAdapter(c, platform)).deleteUserSessions(userId);
  }

  await forgetPendingFlows(c.get('db'), userId);
  // A ticket carries the role it was issued with, so one not used yet mustn’t open a connection
  await deleteUserTickets(c.get('db'), userId);
  // Their tabs’ heartbeats, where there are no live updates, so their locks get the grace period
  await deletePresenceRows(c.get('db'), { userId });
  await platform.realtime?.disconnectUser(c.env, userId);
};

/**
 * Cut a user off: end their access with {@link endUserAccess}, then revoke their Git tokens. In that
 * order, a tab or a session it ends can’t be handed a new token while the old ones are revoked.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {string} userId User ID.
 * @param {object} [options] Options.
 * @param {boolean} [options.sessions] Whether to end their sessions; see {@link endUserAccess}.
 * @param {'all' | 'installation' | 'none'} [options.tokens] Which of their Git tokens to revoke:
 * all of them, only the minted ones, e.g. after a role change, which doesn’t change what their own
 * token can do, or none.
 * @returns {Promise<void>}
 * @throws {HttpError} If the tokens are to be revoked but the data key is unavailable.
 */
export const cutOffUser = async (c, platform, userId, { sessions = true, tokens = 'all' } = {}) => {
  await endUserAccess(c, platform, userId, { sessions });

  if (tokens !== 'none') {
    await revokeGitTokensForRequest(c, platform, await requireDataKeys(c), {
      userId,
      ...(tokens === 'installation' ? { kind: /** @type {const} */ ('installation') } : {}),
    });
  }
};
