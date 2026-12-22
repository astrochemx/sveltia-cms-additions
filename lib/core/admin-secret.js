import {
  ADMIN_SECRET_MIN_LENGTH,
  assertStrongAdminSecret,
  getAdminSecretState,
  getAdminSecretStatus,
  isWeakAdminSecret,
  weakAdminSecret,
} from './admin-secret-strength.js';
import { timingSafeEqualStrings } from './crypto/compare.js';
import { getDataKeys } from './crypto/data-key.js';
import { HttpError } from './http/errors.js';
import { consumeRateLimits } from './rate-limit.js';
import { getDataKeyRow } from './store/data-key.js';

/**
 * @import { Context } from 'hono';
 * @import { AppEnv, Database, Platform } from '../types.js';
 */

export { assertStrongAdminSecret, getAdminSecretState, getAdminSecretStatus, isWeakAdminSecret };

/**
 * Rate limit on wrong admin secrets per client, which bounds how many guesses one address gets: once
 * it’s used up, the client is refused until the window ends, even with the right secret.
 */
const CLIENT_LIMIT = { limit: 10, windowSeconds: 600 };

/**
 * Rate limit on wrong admin secrets across all clients. It never refuses the right secret, so that
 * strangers can’t lock out whoever holds it. It therefore only bounds the volume of wrong requests,
 * not guessing from many addresses: resistance to that rests on the secret being random, which is
 * required of new ones (see {@link isWeakAdminSecret}).
 */
const GLOBAL_LIMIT = { limit: 50, windowSeconds: 600 };

/**
 * Check whether the site’s data key is wrapped with the secret already, without creating one.
 * @param {Database} db Database.
 * @param {string} secret Admin secret.
 * @returns {Promise<boolean>} Result.
 */
const isDataKeyWrappedWith = async (db, secret) =>
  !!(await getDataKeyRow(db)) && (await getDataKeys(db, secret)).status === 'ok';

/**
 * Get a rate limit key for the client. IPv6 addresses are grouped by their `/64` prefix, which a
 * single client usually controls in full.
 * @param {string | undefined} ip Client IP address.
 * @returns {string} Key.
 */
export const getClientKey = (ip) => {
  if (!ip) {
    return 'unknown';
  }

  if (!ip.includes(':')) {
    return ip;
  }

  // Expand `::` so the first four groups are always the prefix
  const [head, tail = ''] = ip.toLowerCase().split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = ip.includes('::') && tail ? tail.split(':') : [];
  const missing = ip.includes('::') ? 8 - headGroups.length - tailGroups.length : 0;
  const groups = [...headGroups, ...Array(Math.max(missing, 0)).fill('0'), ...tailGroups];

  return `${groups
    .slice(0, 4)
    .map((group) => group.padStart(4, '0'))
    .join(':')}::/64`;
};

/**
 * Get a rate limit key for the client that sent a request, from the address Cloudflare reports;
 * see {@link getClientKey}.
 * @param {Context<AppEnv>} c Hono context.
 * @returns {string} Key.
 */
export const getRequestClientKey = (c) => getClientKey(c.req.header('cf-connecting-ip'));

/**
 * Verify the admin secret sent with a request as `Authorization: Bearer <secret>`. Wrong secrets
 * are rate-limited: a client that has sent too many is refused, and those of all clients together
 * are limited without affecting the right one. A weak secret is only accepted on a site whose data
 * key is wrapped with it already, so a new site, a re-wrap and a re-key need a random one.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @returns {Promise<void>}
 * @throws {HttpError} If the secret isn’t configured, is weak where a random one is required, is
 * missing or wrong, or too many wrong attempts have been made.
 */
export const verifyAdminSecret = async (c, platform) => {
  const configured = c.env.ADMIN_SECRET;
  const status = getAdminSecretStatus(configured);

  if (status !== 'ok') {
    throw new HttpError(
      503,
      `admin_secret_${status}`,
      `ADMIN_SECRET must be set to a random value of at least ${ADMIN_SECRET_MIN_LENGTH} ` +
        'characters in the Worker settings.',
    );
  }

  const secret = /** @type {string} */ (configured);
  const [scheme, provided = ''] = (c.req.header('authorization') ?? '').split(' ');
  const clientKey = getRequestClientKey(c);

  // Counted before the secret is compared, so parallel guesses can’t all slip through, and taken
  // back if it’s right. A client over its limit is refused without a comparison, so neither the
  // answer nor its timing tells whether the secret was right
  const { refund } = await consumeRateLimits(platform, c.env, [
    { key: `admin_secret:${clientKey}`, ...CLIENT_LIMIT },
  ]);

  if (scheme === 'Bearer' && (await timingSafeEqualStrings(provided, secret))) {
    await refund();

    // Not said to anyone without the secret. The operator API has no database of its own, and
    // creates no data key
    const db = c.get('db');

    if (db && isWeakAdminSecret(secret) && !(await isDataKeyWrappedWith(db, secret))) {
      throw weakAdminSecret();
    }

    return;
  }

  // The client’s count stays even when this limit is reached, so it still bounds their guesses
  await consumeRateLimits(platform, c.env, [{ key: 'admin_secret:*', ...GLOBAL_LIMIT }]);

  throw new HttpError(401, 'wrong_admin_secret', 'The admin secret is wrong.');
};
