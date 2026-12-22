import { setSetting } from '../../core/settings.js';
import { createConnectionStore } from '../shared/connection-store.js';

/**
 * The settings of the connection to a GitLab instance: the project, and a token per role the admin
 * gave the service, which it rotates.
 * @import { Database, DataKeys } from '../../types.js';
 */

/**
 * A token the service keeps for a role, without the token itself.
 * @typedef {object} StoredTokenInfo
 * @property {string} userId GitLab’s ID of the user the token belongs to, e.g. a project bot or a
 * service account.
 * @property {string} username Username of that user.
 * @property {string | null} expiresAt Expiry date of the token, as `YYYY-MM-DD`, if it has one.
 * @property {number} rotatedAt When the service got or last rotated the token.
 * @property {'personal' | 'project' | null} [rotateVia] Endpoint the token rotates itself with,
 * once known: a personal access token’s, e.g. a service account’s, or a project access token’s.
 */

/**
 * The connection, without its secrets.
 * @typedef {object} GitLabConnectionInfo
 * @property {string} url URL of the instance, without a trailing slash.
 * @property {number} projectId GitLab’s ID of the project.
 * @property {string} project Path of the project, e.g. `group/sub/project`, as last known.
 * @property {StoredTokenInfo} editor Token with the Developer role, which editors and admins get.
 * @property {StoredTokenInfo} viewer Token with the Reporter role, which viewers get.
 * @property {string | null} clientId Application ID of the OAuth application people sign in with,
 * if any.
 */

/**
 * The connection with its secrets.
 * @typedef {GitLabConnectionInfo & { editorToken: string, viewerToken: string,
 * clientSecret: string | null }} GitLabConfig
 */

/**
 * Setting keys of the connection.
 */
export const GITLAB_SETTINGS = {
  connection: 'gitlab_connection',
  editorToken: 'gitlab_editor_token',
  viewerToken: 'gitlab_viewer_token',
  clientSecret: 'gitlab_oauth_client_secret',
  editorRejection: 'gitlab_editor_token_rejection',
  viewerRejection: 'gitlab_viewer_token_rejection',
};

/**
 * Names of the tokens in the connection, by role.
 */
export const TOKEN_FIELDS = /** @type {const} */ ({ editor: 'editorToken', viewer: 'viewerToken' });

/**
 * Storage of the connection.
 */
const store = createConnectionStore(
  {
    connection: GITLAB_SETTINGS.connection,
    editorSecret: GITLAB_SETTINGS.editorToken,
    viewerSecret: GITLAB_SETTINGS.viewerToken,
    clientSecret: GITLAB_SETTINGS.clientSecret,
  },
  TOKEN_FIELDS,
);

/**
 * Get the token of a role from the connection.
 * @param {GitLabConfig} config Connection.
 * @param {'editor' | 'viewer'} bot Role of the token.
 * @returns {string} Token.
 */
export const getToken = (config, bot) => config[TOKEN_FIELDS[bot]];

/**
 * Get the connection, without its secrets.
 * @param {Database} db Database.
 * @returns {Promise<GitLabConnectionInfo | undefined>} Connection, if it’s set up.
 */
export const getConnectionInfo = (db) =>
  /** @type {Promise<GitLabConnectionInfo | undefined>} */ (store.getInfo(db));

/**
 * Get the connection with its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @returns {Promise<GitLabConfig | null>} Connection, if it’s set up and its secrets can be
 * decrypted.
 */
export const getConnectionConfig = (db, keys) =>
  /** @type {Promise<GitLabConfig | null>} */ (store.getConfig(db, keys));

/**
 * Save the connection and its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitLabConfig} config Connection.
 * @param {{ actorId?: string | null }} [options] Options.
 * @returns {Promise<void>}
 */
export const saveConnection = (db, keys, config, options) => store.save(db, keys, config, options);

/**
 * Get what admins see of the connection, without its secrets.
 * @param {GitLabConnectionInfo} info Connection.
 * @param {object} [options] Options.
 * @param {boolean} [options.detailed] Whether to add the tokens’ expiry, as the settings show it,
 * rather than only their usernames, as the setup wizard does.
 * @returns {Record<string, any>} Summary.
 */
export const summarizeConnection = (info, { detailed = false } = {}) => {
  /**
   * Summarize a token.
   * @param {StoredTokenInfo} token Token.
   * @returns {string | { username: string, expires_at: string | null }} Username, with the expiry
   * if detailed.
   */
  const summarizeToken = ({ username, expiresAt }) =>
    detailed ? { username, expires_at: expiresAt } : username;

  return {
    url: info.url,
    repository: info.project,
    tokens: { editor: summarizeToken(info.editor), viewer: summarizeToken(info.viewer) },
    oauth: !!info.clientId,
  };
};

/**
 * Save a rotated token, before anything else, as the old one no longer works.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {'editor' | 'viewer'} bot Role of the token.
 * @param {string} token New token.
 * @param {StoredTokenInfo} tokenInfo What’s known of it.
 * @returns {Promise<void>}
 */
export const saveRotatedToken = async (db, keys, bot, token, tokenInfo) => {
  await store.saveSecret(db, keys, bot, token);

  const info = /** @type {GitLabConnectionInfo} */ (await getConnectionInfo(db));

  await setSetting(db, GITLAB_SETTINGS.connection, { ...info, [bot]: tokenInfo });
};
