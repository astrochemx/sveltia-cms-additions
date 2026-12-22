import { getSetting, setSetting } from '../../core/settings.js';

import { sendGitLabRequest } from './api.js';
import { GITLAB_SETTINGS } from './settings.js';

/**
 * The stored tokens GitLab no longer accepts, e.g. as someone with one rotated or revoked it on
 * GitLab. Each is kept until an admin enters new tokens.
 * @import { Database } from '../../types.js';
 * @import { StoredTokenInfo } from './settings.js';
 */

/**
 * A stored token GitLab has rejected.
 * @typedef {object} TokenRejection
 * @property {number} rotatedAt `rotatedAt` of the token, which tells it apart from one saved or
 * rotated since, to which the rejection doesn’t apply.
 * @property {number} rejectedAt When the rejection was first seen.
 * @property {boolean} rotationRefused Whether a rotation has been refused, which isn’t tried again.
 */

/**
 * Setting keys of the rejections, by token.
 */
const KEYS = /** @type {const} */ ({
  editor: GITLAB_SETTINGS.editorRejection,
  viewer: GITLAB_SETTINGS.viewerRejection,
});

/**
 * Get the rejection of a stored token.
 * @param {Database} db Database.
 * @param {'editor' | 'viewer'} bot Role of the token.
 * @param {StoredTokenInfo} info Token.
 * @returns {Promise<TokenRejection | null>} Rejection, if GitLab has rejected this token.
 */
export const getTokenRejection = async (db, bot, { rotatedAt }) => {
  /** @type {TokenRejection | undefined} */
  const rejection = await getSetting(db, KEYS[bot]);

  return rejection?.rotatedAt === rotatedAt ? rejection : null;
};

/**
 * Record that GitLab has rejected a stored token.
 * @param {Database} db Database.
 * @param {'editor' | 'viewer'} bot Role of the token.
 * @param {StoredTokenInfo} info Token.
 * @param {object} [options] Options.
 * @param {boolean} [options.rotationRefused] Whether it was a rotation that was refused.
 * @returns {Promise<TokenRejection>} Rejection.
 */
export const recordTokenRejection = async (db, bot, info, { rotationRefused = false } = {}) => {
  const previous = await getTokenRejection(db, bot, info);
  const rejection = {
    rotatedAt: info.rotatedAt,
    rejectedAt: previous?.rejectedAt ?? Date.now(),
    rotationRefused: rotationRefused || !!previous?.rotationRefused,
  };

  await setSetting(db, KEYS[bot], rejection);

  return rejection;
};

/**
 * Record the rejection of a stored token that a request was answered with `401` for, if GitLab
 * doesn’t accept the token at all: it also answers `401` to some requests a token isn’t allowed to
 * make, e.g. merging into a protected branch.
 * @param {Database} db Database.
 * @param {object} args Arguments.
 * @param {string} args.url URL of the instance.
 * @param {'editor' | 'viewer'} args.bot Role of the token.
 * @param {string} args.token Token.
 * @param {StoredTokenInfo} args.info What’s known of it.
 * @param {boolean} [args.rotationRefused] Whether it was a rotation that was refused.
 * @returns {Promise<TokenRejection | null>} Rejection, or `null` if GitLab accepts the token or
 * couldn’t tell.
 */
export const confirmTokenRejection = async (db, { url, bot, token, info, rotationRefused }) => {
  const response = await sendGitLabRequest(url, '/api/v4/personal_access_tokens/self', {
    token,
  }).catch(() => null);

  return response?.status === 401 ? recordTokenRejection(db, bot, info, { rotationRefused }) : null;
};
