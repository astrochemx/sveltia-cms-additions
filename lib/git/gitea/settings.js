import { setSetting } from '../../core/settings.js';
import { createConnectionStore } from '../shared/connection-store.js';

/**
 * The settings of the connection to a Gitea or Forgejo instance, under the provider’s ID, e.g.
 * `gitea_connection`.
 * @import { Database, DataKeys } from '../../types.js';
 */

/**
 * A bot account the service mints tokens for, with access to the repository and nothing else.
 * @typedef {object} BotAccount
 * @property {string} login Username.
 * @property {string} id The instance’s ID of the account, as a string.
 */

/**
 * The connection, without its secrets.
 * @typedef {object} GiteaConnectionInfo
 * @property {string} url URL of the instance, without a trailing slash.
 * @property {string} owner Owner of the repository.
 * @property {string} name Name of the repository.
 * @property {boolean | null} repositoryTokens Whether the instance limits a token to the repository,
 * as Forgejo 15 and later can: checked when the connection was saved, and `null` if that couldn’t
 * be told.
 * @property {boolean} [forgejo] Whether the instance is Forgejo. A connection saved before it was
 * recorded has none, and its `repositoryTokens` was assumed rather than checked.
 * @property {BotAccount} editor Bot account with write access, whose tokens editors and admins
 * get.
 * @property {BotAccount} viewer Bot account with read access, whose tokens viewers get.
 * @property {string | null} clientId Client ID of the OAuth application people sign in with, if
 * any.
 */

/**
 * The connection with its secrets.
 * @typedef {GiteaConnectionInfo & { editorPassword: string, viewerPassword: string,
 * clientSecret: string | null }} GiteaConfig
 */

/**
 * Get the setting keys of a provider.
 * @param {string} id Provider ID, e.g. `gitea`.
 * @returns {{ connection: string, editorPassword: string, viewerPassword: string,
 * clientSecret: string }} Keys.
 */
export const getSettingKeys = (id) => ({
  connection: `${id}_connection`,
  editorPassword: `${id}_editor_password`,
  viewerPassword: `${id}_viewer_password`,
  clientSecret: `${id}_oauth_client_secret`,
});

/**
 * Names of the bots’ passwords in the connection, by bot.
 */
const PASSWORD_FIELDS = /** @type {const} */ ({
  editor: 'editorPassword',
  viewer: 'viewerPassword',
});

/**
 * Get a bot’s password from the connection.
 * @param {GiteaConfig} config Connection.
 * @param {'editor' | 'viewer'} bot Bot.
 * @returns {string} Password.
 */
export const getPassword = (config, bot) => config[PASSWORD_FIELDS[bot]];

/**
 * Get the storage of a provider’s connection.
 * @param {string} id Provider ID.
 * @returns {ReturnType<typeof createConnectionStore>} Storage.
 */
const getStore = (id) => {
  const keys = getSettingKeys(id);

  return createConnectionStore(
    {
      connection: keys.connection,
      editorSecret: keys.editorPassword,
      viewerSecret: keys.viewerPassword,
      clientSecret: keys.clientSecret,
    },
    PASSWORD_FIELDS,
  );
};

/**
 * Get the connection, without its secrets.
 * @param {Database} db Database.
 * @param {string} id Provider ID.
 * @returns {Promise<GiteaConnectionInfo | undefined>} Connection, if it’s set up.
 */
export const getConnectionInfo = (db, id) =>
  /** @type {Promise<GiteaConnectionInfo | undefined>} */ (getStore(id).getInfo(db));

/**
 * Get the connection with its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Provider ID.
 * @returns {Promise<GiteaConfig | null>} Connection, if it’s set up and its secrets can be
 * decrypted.
 */
export const getConnectionConfig = (db, keys, id) =>
  /** @type {Promise<GiteaConfig | null>} */ (getStore(id).getConfig(db, keys));

/**
 * Record that a Forgejo instance handed out a token that wasn’t limited to the repository when
 * asked to, so it isn’t asked again and admins are told. A connection saved before the check has no
 * `forgejo`, but only Forgejo was asked then. Nothing changes if the connection has been moved to
 * another instance or repository meanwhile.
 * @param {Database} db Database.
 * @param {string} id Provider ID.
 * @param {Pick<GiteaConnectionInfo, 'url' | 'owner' | 'name'>} connection Connection the token was
 * created with.
 * @returns {Promise<void>}
 */
export const markRepositoryTokensUnlimited = async (db, id, { url, owner, name }) => {
  const info = await getConnectionInfo(db, id);

  if (info && info.url === url && info.owner === owner && info.name === name) {
    await setSetting(db, getSettingKeys(id).connection, {
      ...info,
      forgejo: true,
      repositoryTokens: false,
    });
  }
};

/**
 * Check whether a token the instance has just created is limited to the repository and nothing
 * else. Forgejo 15 and later list the repositories of a limited token in the response; older
 * versions, and Gitea, ignore the limit they’re asked for and list none.
 * @param {{ repositories?: { owner?: string, name?: string }[] | null }} token Created token.
 * @param {{ owner: string, name: string }} repository Repository.
 * @returns {boolean} Result.
 */
export const isLimitedToRepository = ({ repositories }, { owner, name }) =>
  repositories?.length === 1 &&
  repositories[0].owner?.toLowerCase() === owner.toLowerCase() &&
  repositories[0].name?.toLowerCase() === name.toLowerCase();

/**
 * Get what admins see of the connection, without its secrets.
 * @param {GiteaConnectionInfo} info Connection.
 * @param {object} [options] Options.
 * @param {boolean} [options.detailed] Whether to add whether tokens are limited to the repository,
 * as the settings show it, unlike the setup wizard. `repository_tokens` is only `true` once
 * checked; `repository_tokens_unverified` is added for a Forgejo instance where it isn’t.
 * @returns {Record<string, any>} Summary.
 */
export const summarizeConnection = (info, { detailed = false } = {}) => {
  const verified = !!info.forgejo && info.repositoryTokens === true;
  // Forgejo, or a connection saved before it was checked, which assumed the limit
  const unverified = !verified && (!!info.forgejo || info.repositoryTokens !== false);

  return {
    url: info.url,
    repository: `${info.owner}/${info.name}`,
    ...(detailed ? { repository_tokens: verified } : {}),
    ...(detailed && unverified ? { repository_tokens_unverified: true } : {}),
    bots: { editor: info.editor.login, viewer: info.viewer.login },
    oauth: !!info.clientId,
  };
};

/**
 * Save the connection and its secrets.
 * @param {Database} db Database.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {string} id Provider ID.
 * @param {GiteaConfig} config Connection.
 * @param {{ actorId?: string | null }} [options] Options.
 * @returns {Promise<void>}
 */
export const saveConnection = (db, keys, id, config, options) =>
  getStore(id).save(db, keys, config, options);
