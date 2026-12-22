import { HttpError } from './http/errors.js';

/**
 * How good `ADMIN_SECRET` is: whether it’s long enough to use, and random enough to create or wrap a
 * data key with. A leaf module, which `admin-secret.js` and `crypto/data-key.js` both import.
 */

/**
 * Minimum length of `ADMIN_SECRET`. `openssl rand -base64 32` produces 44 characters.
 */
export const ADMIN_SECRET_MIN_LENGTH = 32;

/**
 * Fewest distinct characters a random secret has, far below what chance gives. With the other
 * checks in {@link isWeakAdminSecret}, about 3 in 100,000 random secrets of 32 hex digits and 0.3%
 * of 32 decimal digits are rejected, but practically none of 64 hex digits or 44 base64 characters.
 */
const ADMIN_SECRET_MIN_DISTINCT_CHARS = 8;

/**
 * Largest share of a random secret a single character makes up.
 */
const ADMIN_SECRET_MAX_CHAR_SHARE = 1 / 3;

/**
 * A passphrase: four or more words, lower-case or capitalized, with separators between them, and
 * maybe digits or punctuation at the end.
 */
const PASSPHRASE_REGEX = /^[A-Z]?[a-z]+(?:[ ._-]+[A-Z]?[a-z]+){3,}[ ._\d!?-]*$/;

/**
 * Check whether `ADMIN_SECRET` is configured properly.
 * @param {string | undefined} secret Configured secret.
 * @returns {'ok' | 'missing' | 'too_short'} Status.
 */
export const getAdminSecretStatus = (secret) => {
  if (!secret) {
    return 'missing';
  }

  return secret.length < ADMIN_SECRET_MIN_LENGTH ? 'too_short' : 'ok';
};

/**
 * Check whether a secret doesn’t look random, so it could be guessed offline from a copy of the
 * database, as the key that wraps the data key is derived from it cheaply: too few distinct
 * characters, mostly one character, a short pattern repeated, or words like a passphrase. This
 * catches the obvious cases only; the output of `openssl rand` passes.
 * @param {string} secret Secret.
 * @returns {boolean} Result.
 */
export const isWeakAdminSecret = (secret) => {
  /** @type {Map<string, number>} */
  const counts = new Map();

  [...secret].forEach((char) => counts.set(char, (counts.get(char) ?? 0) + 1));

  return (
    counts.size < ADMIN_SECRET_MIN_DISTINCT_CHARS ||
    Math.max(...counts.values()) > secret.length * ADMIN_SECRET_MAX_CHAR_SHARE ||
    // Repeats a pattern of up to half its length, if it equals itself shifted by that much
    Array.from({ length: Math.floor(secret.length / 2) }, (_, index) => index + 1).some(
      (period) => secret.slice(period) === secret.slice(0, -period),
    ) ||
    PASSPHRASE_REGEX.test(secret)
  );
};

/**
 * Get the state of `ADMIN_SECRET` to report to whoever holds it. Unlike
 * {@link getAdminSecretStatus}, which tells whether the secret can be used at all, it also warns
 * about a weak one, which a site set up with it goes on using.
 * @param {string | undefined} secret Configured secret.
 * @returns {'ok' | 'weak' | 'missing' | 'too_short'} State.
 */
export const getAdminSecretState = (secret) => {
  const status = getAdminSecretStatus(secret);

  return status === 'ok' && isWeakAdminSecret(/** @type {string} */ (secret)) ? 'weak' : status;
};

/**
 * Get the error for a weak secret where a random one is required.
 * @returns {HttpError} Error.
 */
export const weakAdminSecret = () =>
  new HttpError(
    503,
    'admin_secret_weak',
    'ADMIN_SECRET doesn’t look random. Set it to the output of `openssl rand -base64 32` in the ' +
      'Worker settings.',
  );

/**
 * Refuse a weak secret. To be called before a data key is created or wrapped with it.
 * @param {string} secret Admin secret.
 * @throws {HttpError} If the secret is weak.
 */
export const assertStrongAdminSecret = (secret) => {
  if (isWeakAdminSecret(secret)) {
    throw weakAdminSecret();
  }
};
