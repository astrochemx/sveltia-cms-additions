/**
 * Control characters, line breaks included.
 */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTER_REGEX = /[\x00-\x1f\x7f]/;

/**
 * Check whether a value has a line break or another control character, which would break a header
 * or a single-line field, e.g. an API key or an email sender’s name.
 * @param {string} value Value.
 * @returns {boolean} Result.
 */
export const hasControlCharacters = (value) => CONTROL_CHARACTER_REGEX.test(value);

/**
 * Control characters, including line breaks and tabs, and the Unicode line and paragraph
 * separators, which have no place in a name. A line break in a name would add a line of its own
 * to a commit message that credits the user, e.g. a forged `Co-authored-by` trailer.
 */
const NAME_CONTROL_REGEX = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;

/**
 * Keep a name that wasn’t checked when it was stored, or comes from a Git provider, on one line.
 * @param {string} name Name.
 * @returns {string} Name, with each run of control characters replaced with a space, trimmed.
 */
export const toSingleLineName = (name) => name.replace(NAME_CONTROL_REGEX, ' ').trim();

/**
 * Check whether a name has a character {@link toSingleLineName} would replace.
 * @param {string} name Name.
 * @returns {boolean} Result.
 */
export const hasNameControlCharacters = (name) => name.search(NAME_CONTROL_REGEX) !== -1;

/**
 * Longest entry key, e.g. of a lock, presence or comment: a collection name, an entry slug or file
 * name, and for a lock a branch.
 */
export const MAX_KEY_LENGTH = 512;

/**
 * Check whether a value is a valid entry key: a non-empty string of up to {@link MAX_KEY_LENGTH}
 * characters.
 * @param {unknown} value Value.
 * @returns {value is string} Result.
 */
export const isEntryKey = (value) =>
  typeof value === 'string' && value.length > 0 && value.length <= MAX_KEY_LENGTH;

/**
 * Longest email address, as SMTP allows.
 */
export const MAX_EMAIL_LENGTH = 254;
