import { GitLabError, sendGitLabRequest } from './api.js';
import { confirmTokenRejection, getTokenRejection } from './rejections.js';
import { getConnectionConfig, getToken, saveRotatedToken, TOKEN_FIELDS } from './settings.js';

/**
 * When and how the stored GitLab tokens are rotated.
 * @import { Database, DataKeys } from '../../types.js';
 * @import { TokenRejection } from './rejections.js';
 * @import { GitLabConfig, StoredTokenInfo } from './settings.js';
 */

/**
 * How often a stored token is rotated on the schedule.
 */
export const ROTATION_INTERVAL = 7 * 24 * 60 * 60 * 1000;

/**
 * How long before its expiry a stored token is rotated, at the latest.
 */
const EXPIRY_MARGIN = 7 * 24 * 60 * 60 * 1000;

/**
 * How long a rotated token lasts, which keeps it usable for a while should the rotations stop.
 */
const ROTATED_LIFETIME_DAYS = 30;

/**
 * Get the expiry date of a rotated token.
 * @returns {string} Date, as `YYYY-MM-DD`.
 */
const getRotatedExpiry = () =>
  new Date(Date.now() + ROTATED_LIFETIME_DAYS * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);

/**
 * Get when a stored token is due to be rotated on the schedule.
 * @param {StoredTokenInfo} info Token.
 * @returns {number} Time.
 */
export const getRotationDueAt = ({ rotatedAt, expiresAt }) =>
  Math.min(
    rotatedAt + ROTATION_INTERVAL,
    expiresAt ? Date.parse(expiresAt) - EXPIRY_MARGIN : Infinity,
  );

/**
 * The last rotation asked for, per database and token, so a token is never rotated twice at once:
 * the second rotation would use the token the first has just replaced, which GitLab takes as a
 * sign the token leaked, and revokes every token of its family.
 * @type {WeakMap<object, Map<string, Promise<void>>>}
 */
const rotations = new WeakMap();

/**
 * Create the rotation of a connection’s tokens, which rotate themselves.
 * @param {Database} db Database, where rotated tokens are saved.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitLabConfig} current Connection, which a rotation updates.
 * @param {Record<'editor' | 'viewer', TokenRejection | null>} rejections Rejections of the
 * connection’s tokens, which a refused rotation updates.
 * @returns {(bot: 'editor' | 'viewer') => Promise<void>} Function that rotates a token once the
 * rotations of it already asked for are done.
 */
export const createTokenRotation = (db, keys, current, rejections) => {
  /**
   * Send a rotation request with a token, to an endpoint.
   * @param {string} token Token.
   * @param {'personal' | 'project'} via Endpoint.
   * @param {object} [options] Options.
   * @param {boolean} [options.withExpiry] Whether to ask for the expiry of a rotated token, which an
   * instance whose admin set a shorter maximum lifetime refuses.
   * @returns {Promise<Response>} Response.
   */
  const sendRotation = (token, via, { withExpiry = true } = {}) =>
    sendGitLabRequest(
      current.url,
      via === 'personal'
        ? '/api/v4/personal_access_tokens/self/rotate'
        : `/api/v4/projects/${current.projectId}/access_tokens/self/rotate`,
      { method: 'POST', token, body: withExpiry ? { expires_at: getRotatedExpiry() } : {} },
    );

  /**
   * Rotate a token with itself, and save the new one before anything else. A token GitLab rejects is
   * recorded as such and left alone afterwards, until an admin enters new ones.
   * @param {'editor' | 'viewer'} bot Token.
   * @returns {Promise<void>}
   * @throws {GitLabError} If GitLab refuses for another reason.
   */
  const rotate = async (bot) => {
    // The token as last saved, which another connection may have rotated since this one was made:
    // rotating with a replaced token would make GitLab revoke the whole family
    const latest = await getConnectionConfig(db, keys);

    if (!latest) {
      throw new GitLabError(0, 'The connection to GitLab is gone.');
    }

    Object.assign(current, {
      [bot]: latest[bot],
      editorToken: latest.editorToken,
      viewerToken: latest.viewerToken,
    });

    const info = current[bot];
    const token = getToken(current, bot);

    // Once one rotation has been refused, another can’t succeed. A token rejected elsewhere is
    // still tried once, as GitLab revokes the whole family of a replaced token that’s used again,
    // including the token someone replaced it with
    if ((await getTokenRejection(db, bot, info))?.rotationRefused) {
      return;
    }

    /** @type {'personal' | 'project'} */
    let via = info.rotateVia ?? 'personal';
    let response = await sendRotation(token, via);

    // A project access token may only rotate itself with the project’s endpoint
    if (!info.rotateVia && [403, 404].includes(response.status)) {
      via = 'project';
      response = await sendRotation(token, via);
    }

    // An instance may limit how long a token lasts, which is then left to it
    if (response.status === 400) {
      response = await sendRotation(token, via, { withExpiry: false });
    }

    if (response.status === 401) {
      const rejection = await confirmTokenRejection(db, {
        url: current.url,
        bot,
        token,
        info,
        rotationRefused: true,
      });

      if (rejection) {
        Object.assign(rejections, { [bot]: rejection });

        return;
      }
    }

    if (!response.ok) {
      throw new GitLabError(response.status, `GitLab refused to rotate the ${bot} token.`);
    }

    /** @type {{ token: string, expires_at?: string | null }} */
    const rotated = await response.json();
    /** @type {StoredTokenInfo} */
    const tokenInfo = {
      ...info,
      expiresAt: rotated.expires_at ?? null,
      rotatedAt: Date.now(),
      rotateVia: via,
    };

    // An admin may have replaced the tokens meanwhile, whose new one stays: the rotated old one is
    // theirs to revoke on GitLab, with the rest of its family
    const stored = await getConnectionConfig(db, keys);

    if (!stored || getToken(stored, bot) !== token) {
      return;
    }

    await saveRotatedToken(db, keys, bot, rotated.token, tokenInfo);
    Object.assign(current, { [bot]: tokenInfo, [TOKEN_FIELDS[bot]]: rotated.token });
  };

  /**
   * Rotate a token once the rotations of it already asked for are done, so no two run at once. A
   * rotation asked for meanwhile isn’t skipped, as the token it would replace may have been handed
   * to someone who lost access since the previous one started.
   * @param {'editor' | 'viewer'} bot Token.
   * @returns {Promise<void>}
   */
  return (bot) => {
    let queues = rotations.get(db);

    if (!queues) {
      queues = new Map();
      rotations.set(db, queues);
    }

    const previous = queues.get(bot) ?? Promise.resolve();
    const promise = previous.catch(() => undefined).then(() => rotate(bot));

    queues.set(bot, promise);

    return promise;
  };
};
