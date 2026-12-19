/**
 * Times the scheduled publishing and the scheduled rebuilds share.
 */

/**
 * Shortest and longest waits between two attempts of something scheduled.
 */
const MIN_RETRY_DELAY = 30 * 1000;
const MAX_RETRY_DELAY = 10 * 60 * 1000;

/**
 * Get how long to wait before trying something scheduled again, twice as long after each attempt.
 * @param {number} attempts Number of doublings so far.
 * @returns {number} Milliseconds.
 */
export const getRetryDelay = (attempts) =>
  Math.min(MIN_RETRY_DELAY * 2 ** Math.min(attempts, 10), MAX_RETRY_DELAY);

/**
 * Read a date and time in ISO 8601 with a time zone, as a request gives it.
 * @param {unknown} value Value.
 * @returns {number} Time, or `NaN` if it isn’t one.
 */
export const parseDateTime = (value) =>
  typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2})$/.test(value)
    ? Date.parse(value)
    : NaN;
