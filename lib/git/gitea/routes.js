import { scheduleTokenRevocation } from '../../core/git-tokens.js';
import { HttpError } from '../../core/http/errors.js';
import { countPendingRevocations } from '../../core/store/tokens.js';
import {
  normalizeInstanceUrl as normalizeUrl,
  readOAuthApplication,
  readRepositoryPath,
  registerConnectionRoutes,
  REPOSITORY_REGEX,
} from '../shared/connection.js';
import { toBasicAuth } from '../shared/http.js';

import { fetchGitea, GiteaError, sendGiteaRequest } from './api.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  getPassword,
  getSettingKeys,
  isLimitedToRepository,
  saveConnection,
  summarizeConnection,
} from './settings.js';

/**
 * The routes that connect the service to a Gitea or Forgejo instance, and show the connection to
 * admins: `/v1/setup/{id}` and `/v1/settings/{id}`, e.g. `/v1/setup/gitea`.
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Database, DataKeys, Platform } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 * @import { SentOAuthApplication } from '../shared/connection.js';
 * @import { BotAccount, GiteaConfig, GiteaConnectionInfo } from './settings.js';
 */

/**
 * A connection as an admin sent it, checked with the instance.
 * @typedef {Omit<GiteaConfig, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }}
 * SentConnection
 */

/**
 * A repository as the instance describes it to a bot.
 * @typedef {object} RepositoryInfo
 * @property {string} default_branch Default branch.
 * @property {{ admin?: boolean, push?: boolean, pull?: boolean }} [permissions] The bot’s access.
 */

/**
 * Normalize the URL of an instance an admin entered: HTTPS only, without a query, a hash or a
 * trailing slash. A path is kept, for an instance served under one.
 * @param {unknown} value Value.
 * @returns {string} URL.
 * @throws {HttpError} If it’s not a valid HTTPS URL.
 */
export const normalizeInstanceUrl = (value) => normalizeUrl(value, { label: 'the Git host' });

/**
 * Read a bot account’s username and password from a request body.
 * @param {any} value Value.
 * @param {'editor' | 'viewer'} bot Bot.
 * @returns {{ login: string, password: string }} Credentials.
 * @throws {HttpError} If they’re missing.
 */
const readBotCredentials = (value, bot) => {
  const { login, password } = value ?? {};

  if (typeof login !== 'string' || !login || typeof password !== 'string' || !password) {
    throw new HttpError(400, 'invalid_body', `The ${bot} bot needs a username and a password.`);
  }

  return { login, password };
};

/**
 * Check a bot account with the instance: its credentials, and its access to the repository, which
 * must be what its role needs and no more. A bot that could administer the repository could change
 * its settings or collaborators with the tokens handed out.
 * @param {string} url URL of the instance.
 * @param {string} repository Repository, as `owner/name`.
 * @param {'editor' | 'viewer'} bot Bot.
 * @param {{ login: string, password: string }} credentials Credentials.
 * @returns {Promise<BotAccount & { defaultBranch: string }>} The account, and the repository’s
 * default branch.
 * @throws {HttpError} If the account can’t be used.
 */
const checkBot = async (url, repository, bot, { login, password }) => {
  const auth = toBasicAuth(login, password);
  /** @type {{ id: number, login: string }} */
  let user;

  try {
    user = await fetchGitea(url, '/user', { auth });
  } catch (error) {
    if (error instanceof GiteaError && [401, 403].includes(error.providerStatus)) {
      throw new HttpError(
        400,
        'invalid_bot_credentials',
        `The Git host doesn’t accept the ${bot} bot’s username and password. A bot account can’t ` +
          'use two-factor authentication.',
      );
    }

    throw error;
  }

  /** @type {RepositoryInfo} */
  let repo;

  try {
    repo = await fetchGitea(url, `/repos/${repository}`, { auth });
  } catch (error) {
    if (error instanceof GiteaError && error.providerStatus === 404) {
      throw new HttpError(
        400,
        'repository_not_found',
        `The ${bot} bot can’t see the repository ${repository}.`,
      );
    }

    throw error;
  }

  const { admin = false, push = false, pull = false } = repo.permissions ?? {};

  if (admin) {
    throw new HttpError(
      400,
      'bot_is_admin',
      `The ${bot} bot must not be an admin of the repository. Give it ` +
        `${bot === 'editor' ? 'write' : 'read'} access only.`,
    );
  }

  if (bot === 'editor' && !push) {
    throw new HttpError(400, 'bot_cannot_write', 'The editor bot needs write access.');
  }

  if (bot === 'viewer' && (push || !pull)) {
    throw new HttpError(400, 'bot_can_write', 'The viewer bot needs read access only.');
  }

  return { login: user.login, id: String(user.id), defaultBranch: repo.default_branch };
};

/**
 * Check whether a Forgejo instance really limits a token to the repository, by creating one with
 * the editor bot that only reads, and deleting it right away. Its value is never kept.
 * @param {string} url URL of the instance.
 * @param {{ owner: string, name: string }} repository Repository.
 * @param {{ login: string, password: string }} credentials The editor bot’s credentials.
 * @returns {Promise<boolean | null>} `true` if it does, `false` if it ignores the limit, or `null`
 * if that can’t be told, e.g. the instance refuses to create the token.
 */
const probeRepositoryTokens = async (url, { owner, name }, { login, password }) => {
  const auth = toBasicAuth(login, password);
  const path = `/users/${encodeURIComponent(login)}/tokens`;
  // Not a site’s prefix, so no sweep takes it for one of its tokens
  const tokenName = `sveltia-cms-additions-probe-${crypto.randomUUID()}`;

  try {
    /** @type {{ repositories?: { owner: string, name: string }[] | null }} */
    const created = await fetchGitea(url, path, {
      method: 'POST',
      auth,
      body: { name: tokenName, scopes: ['read:repository'], repositories: [{ owner, name }] },
    });

    if (isLimitedToRepository(created, { owner, name })) {
      return true;
    }

    // A limit other than the one asked for isn’t expected, so it’s left to the check of each token
    return created.repositories?.length ? null : false;
  } catch {
    return null;
  } finally {
    // By name, as the response may have been lost after the token was created
    await sendGiteaRequest(url, `/api/v1${path}/${tokenName}`, { method: 'DELETE', auth }).catch(
      () => {},
    );
  }
};

/**
 * Check what an admin sent to connect the service to an instance, with the instance.
 * @param {Record<string, any>} body Request body.
 * @returns {Promise<SentConnection>} Connection.
 * @throws {HttpError} If it can’t be used.
 */
const readConnection = async (body) => {
  const url = normalizeInstanceUrl(body.url);
  const repo = readRepositoryPath(
    body.repo,
    REPOSITORY_REGEX,
    'The repository must be `owner/name`.',
  );

  const editorCredentials = readBotCredentials(body.editor, 'editor');
  const viewerCredentials = readBotCredentials(body.viewer, 'viewer');

  if (editorCredentials.login.toLowerCase() === viewerCredentials.login.toLowerCase()) {
    throw new HttpError(400, 'same_bot', 'The editor and the viewer need a bot account each.');
  }

  const oauth = readOAuthApplication(body.oauth);
  const version = await sendGiteaRequest(url, '/api/v1/version').catch(() => null);

  if (!version?.ok) {
    throw new HttpError(400, 'invalid_url', 'There is no Gitea or Forgejo instance at this URL.');
  }

  const [editor, viewer, forgejoVersion] = await Promise.all([
    checkBot(url, repo, 'editor', editorCredentials),
    checkBot(url, repo, 'viewer', viewerCredentials),
    // Only Forgejo has this, and only it can limit a token to a repository
    sendGiteaRequest(url, '/api/forgejo/v1/version').catch(() => null),
  ]);

  const [owner, name] = repo.split('/');
  const forgejo = !!forgejoVersion?.ok;

  return {
    url,
    owner,
    name,
    forgejo,
    repositoryTokens: forgejo
      ? await probeRepositoryTokens(url, { owner, name }, editorCredentials)
      : false,
    editor: { login: editor.login, id: editor.id },
    viewer: { login: viewer.login, id: viewer.id },
    editorPassword: editorCredentials.password,
    viewerPassword: viewerCredentials.password,
    oauth,
  };
};

/**
 * Check both bots with the instance.
 * @param {GiteaConfig} config Connection.
 * @param {GiteaConnectionInfo} info Connection, without its secrets.
 * @returns {Promise<Record<string, any>>} The default branch.
 */
const checkConnection = async (config, info) => {
  const repository = `${info.owner}/${info.name}`;
  const [editor] = await Promise.all(
    /** @type {const} */ (['editor', 'viewer']).map((bot) =>
      checkBot(config.url, repository, bot, {
        login: config[bot].login,
        password: getPassword(config, bot),
      }),
    ),
  );

  return { default_branch: editor.defaultBranch };
};

/**
 * Register the routes of a Gitea or Forgejo provider. Saving a connection revokes the tokens minted
 * so far, with the previous connection, and runs the token revocations soon, which also deletes the
 * tokens the service lost track of, e.g. after a re-key.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 * @param {GitProvider} provider Provider.
 * @returns {void}
 */
export const registerGiteaRoutes = (app, platform, provider) =>
  registerConnectionRoutes(app, platform, {
    provider,
    /**
     * Get the connection, without its secrets.
     * @param {Database} db Database.
     * @returns {Promise<GiteaConnectionInfo | undefined>} Connection.
     */
    getConnectionInfo: (db) => getConnectionInfo(db, provider.id),
    /**
     * Get the connection with the bots’ passwords.
     * @param {Database} db Database.
     * @param {DataKeys} keys Keys derived from the data key.
     * @returns {Promise<GiteaConfig | null>} Connection.
     */
    getConnectionConfig: (db, keys) => getConnectionConfig(db, keys, provider.id),
    /**
     * Save the connection.
     * @param {Database} db Database.
     * @param {DataKeys} keys Keys derived from the data key.
     * @param {GiteaConfig} config Connection.
     * @param {{ actorId: string | null }} options Options.
     * @returns {Promise<void>}
     */
    saveConnection: (db, keys, config, options) =>
      saveConnection(db, keys, provider.id, config, options),
    clientSecretSetting: getSettingKeys(provider.id).clientSecret,
    /**
     * Get what admins see of the connection.
     * @param {GiteaConnectionInfo} info Connection.
     * @returns {Record<string, any>} Summary.
     */
    summarizeConnection: (info) => summarizeConnection(info, { detailed: true }),
    readConnection,
    checkConnection,
    revokeOwnTokens: true,
    /**
     * Check that the bots aren’t replaced while their tokens are waiting to be revoked.
     * @param {Context<AppEnv>} c Hono context.
     * @param {{ previous: GiteaConfig | null, config: GiteaConfig }} args Connections.
     * @returns {Promise<void>}
     * @throws {HttpError} If they are.
     */
    checkReplacement: async (c, { previous, config }) => {
      // A token is revoked through the bot it belongs to, so a bot can’t be swapped for another
      // while its tokens are still waiting to be revoked, e.g. while the instance is down: they’d
      // be looked for under the new bot, and stay usable
      const botChanged =
        !!previous &&
        (previous.url !== config.url ||
          /** @type {const} */ (['editor', 'viewer']).some(
            (bot) =>
              previous[bot].id !== config[bot].id ||
              previous[bot].login.toLowerCase() !== config[bot].login.toLowerCase(),
          ));

      if (
        botChanged &&
        c.get('gitProvider').id === provider.id &&
        (await countPendingRevocations(c.get('db'), { kind: 'installation' })) > 0
      ) {
        throw new HttpError(
          409,
          'tokens_pending',
          'The tokens of the current bot accounts haven’t all been revoked yet. Try again later.',
        );
      }
    },
    /**
     * Run the token revocations soon, even if a run is due later, e.g. when a token stops being
     * handed out.
     * @param {Database} db Database.
     * @returns {Promise<number | null>} When the jobs are next due.
     */
    scheduleJobs: (db) => scheduleTokenRevocation(db, { by: Date.now() + 60 * 1000 }),
  });
