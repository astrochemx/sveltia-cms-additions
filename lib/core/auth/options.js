import { admin } from 'better-auth/plugins/admin';
import { bearer } from 'better-auth/plugins/bearer';
import { username } from 'better-auth/plugins/username';

import { hashPrehash, PREHASH_LENGTH, verifyPrehash } from './password.js';

/**
 * @import { BetterAuthOptions } from 'better-auth';
 */

/**
 * Roles, from the most to the least privileged.
 */
export const ROLES = /** @type {const} */ (['admin', 'editor', 'viewer']);

/**
 * Check whether a role can change content, which an editor or an admin can, but a viewer can’t,
 * nor anyone whose role is unknown.
 * @param {unknown} role Role.
 * @returns {boolean} Result.
 */
export const canEdit = (role) => role === 'admin' || role === 'editor';

/**
 * How long a session lasts without being used. Using it extends it, at most once an hour.
 */
const SESSION_IDLE_TIMEOUT = 24 * 60 * 60;

/**
 * How long a session lasts in any case, however often it’s used.
 */
export const SESSION_MAX_AGE = 7 * 24 * 60 * 60;

/**
 * Check a stored session can still be used: it hasn’t been idle for too long, which its expiry
 * date tells, nor reached its maximum age.
 * @param {{ createdAt: string | number | Date, expiresAt: string | number | Date }} session Dates
 * of the session.
 * @param {number} [now] Current time.
 * @returns {boolean} Result.
 */
export const isSessionAlive = ({ createdAt, expiresAt }, now = Date.now()) =>
  new Date(expiresAt).getTime() > now &&
  now - new Date(createdAt).getTime() <= SESSION_MAX_AGE * 1000;

/**
 * Shortest username.
 */
export const MIN_USERNAME_LENGTH = 3;

/**
 * Longest username.
 */
export const MAX_USERNAME_LENGTH = 30;

/**
 * A username: lower-case letters, digits, dots, hyphens and underscores, {@link MIN_USERNAME_LENGTH}
 * to {@link MAX_USERNAME_LENGTH} characters.
 */
export const USERNAME_REGEX = new RegExp(
  `^[a-z\\d._-]{${MIN_USERNAME_LENGTH},${MAX_USERNAME_LENGTH}}$`,
);

/**
 * Create the Better Auth options. They are kept free of platform code so the database schema can
 * also be generated outside the Workers runtime; see `scripts/print-auth-schema.js`.
 *
 * Better Auth’s own HTTP handler is never exposed: the `/v1` routes call `auth.api` on the server,
 * so endpoints we don’t use can’t be reached, and plugins we don’t need aren’t installed.
 * @param {object} args Arguments.
 * @param {any} args.database Database, e.g. a Kysely dialect.
 * @param {string} args.secret Session-signing secret, derived from the data key.
 * @param {string} args.baseURL Origin of the service.
 * @returns {BetterAuthOptions} Options.
 */
export const getAuthOptions = ({ database, secret, baseURL }) => ({
  database,
  secret,
  baseURL,
  basePath: '/auth',
  telemetry: { enabled: false },
  logger: { level: 'error' },
  // Requests are rate-limited by our own routes with the Durable Object, since Better Auth’s
  // in-memory counters don’t work across Workers isolates
  rateLimit: { enabled: false },
  emailAndPassword: {
    enabled: true,
    disableSignUp: true,
    // The “password” is always a prehash of a fixed length
    minPasswordLength: PREHASH_LENGTH,
    maxPasswordLength: PREHASH_LENGTH,
    password: { hash: hashPrehash, verify: verifyPrehash },
  },
  session: {
    expiresIn: SESSION_IDLE_TIMEOUT,
    updateAge: 60 * 60,
  },
  account: {
    accountLinking: { enabled: false },
  },
  user: {
    additionalFields: {
      mustChangePassword: { type: 'boolean', required: false, defaultValue: false, input: false },
    },
  },
  plugins: [
    admin({ defaultRole: 'viewer', adminRoles: ['admin'] }),
    username({
      minUsernameLength: MIN_USERNAME_LENGTH,
      maxUsernameLength: MAX_USERNAME_LENGTH,
      /**
       * Check a username after Better Auth lower-cases it.
       * @param {string} value Username.
       * @returns {boolean} Whether it’s valid.
       */
      usernameValidator: (value) => USERNAME_REGEX.test(value),
    }),
    bearer({ requireSignature: true }),
  ],
});
