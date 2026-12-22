import { getRegistryObject } from './tenants.js';

/**
 * Fixed-window rate limits, counted in a Durable Object instance’s SQL storage. A check and its
 * increment are one statement, so they’re atomic.
 * @import { RateLimiter, RateLimitResult, SqlStorage } from '../../types.js';
 */

/**
 * Rate limit counters kept across every tenant, in the registry, rather than in each tenant: the
 * admin secret is the same for all of them, so counting attempts per tenant would let an attacker
 * multiply their guesses by the number of tenants.
 */
const GLOBAL_RATE_LIMIT_PREFIX = 'admin_secret:';

/**
 * Header with which a tenant’s instance tells the Worker that it holds no tenant, so the Worker can
 * limit such lookups. The response it’s on never reaches the client.
 */
export const UNKNOWN_TENANT_HEADER = 'x-additions-unknown-tenant';

/**
 * Requests for a tenant that doesn’t exist allowed per client, so tenant IDs, which may be the
 * names of an agency’s clients, can’t be tried out quickly.
 */
export const UNKNOWN_TENANT_LIMIT = { limit: 30, windowSeconds: 600 };

/**
 * Create the table of the counters, if needed.
 * @param {SqlStorage} sql Storage.
 */
export const createRateLimitTable = (sql) => {
  sql.exec(
    'CREATE TABLE IF NOT EXISTS rate_limit ' +
      '(key TEXT PRIMARY KEY, count INTEGER NOT NULL, reset_at INTEGER NOT NULL)',
  );
};

/**
 * Count a request against a rate limit.
 * @param {SqlStorage} sql Storage.
 * @param {object} args Arguments.
 * @param {string} args.key Counter key.
 * @param {number} args.limit Requests allowed per window.
 * @param {number} args.windowSeconds Window length.
 * @param {number} [args.now] Current time.
 * @returns {RateLimitResult} Result.
 */
export const consumeRateLimit = (sql, { key, limit, windowSeconds, now = Date.now() }) => {
  sql.exec('DELETE FROM rate_limit WHERE reset_at <= ?', now);

  // Counted in one statement, which leaves a counter at the limit as it is
  const [counted] = sql
    .exec(
      'INSERT INTO rate_limit (key, count, reset_at) VALUES (?, 1, ?) ON CONFLICT (key) ' +
        'DO UPDATE SET count = count + 1 WHERE count < ? RETURNING count',
      key,
      now + windowSeconds * 1000,
      limit,
    )
    .toArray();

  if (counted) {
    return { allowed: true, retryAfter: 0 };
  }

  const { reset_at: resetAt } = sql
    .exec('SELECT reset_at FROM rate_limit WHERE key = ?', key)
    .one();

  return { allowed: false, retryAfter: Math.ceil((Number(resetAt) - now) / 1000) };
};

/**
 * Take back a request counted with {@link consumeRateLimit}, e.g. a successful attempt where only
 * failures should count.
 * @param {SqlStorage} sql Storage.
 * @param {string} key Counter key.
 */
export const refundRateLimit = (sql, key) => {
  sql.exec('UPDATE rate_limit SET count = count - 1 WHERE key = ? AND count > 0', key);
};

/**
 * Create the rate limits of the platform. Those shared by every tenant are counted in the registry,
 * and any other by the instance that serves the tenant, if given, or in the registry too.
 * @param {object} [local] Counters of the instance that serves the tenant.
 * @param {(key: string, limit: number, windowSeconds: number) => RateLimitResult} local.consume
 * Function that counts a request.
 * @param {(key: string) => void} local.refund Function that takes back a counted request.
 * @returns {RateLimiter} Rate limits.
 */
export const createRateLimits = (local) => {
  /**
   * Check whether a counter is shared by every tenant.
   * @param {string} key Counter key.
   * @returns {boolean} Result.
   */
  const isRegistryKey = (key) => key.startsWith(GLOBAL_RATE_LIMIT_PREFIX);

  return {
    /**
     * Count a request against a rate limit.
     * @param {Record<string, any>} env Bindings.
     * @param {string} key Counter key.
     * @param {{ limit: number, windowSeconds: number }} options Options.
     * @returns {Promise<RateLimitResult>} Result.
     */
    consume: (env, key, { limit, windowSeconds }) =>
      !local || isRegistryKey(key)
        ? getRegistryObject(env).consumeRateLimit(key, limit, windowSeconds)
        : Promise.resolve(local.consume(key, limit, windowSeconds)),
    /**
     * Take back a counted request.
     * @param {Record<string, any>} env Bindings.
     * @param {string} key Counter key.
     * @returns {Promise<void>}
     */
    refund: async (env, key) => {
      if (!local || isRegistryKey(key)) {
        await getRegistryObject(env).refundRateLimit(key);
      } else {
        local.refund(key);
      }
    },
  };
};
