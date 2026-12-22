import { getSiteId } from '../../core/settings.js';
import { normalizeGroupName, ownsRepository } from '../shared/groups.js';
import { nullIfNotFound, toBasicAuth } from '../shared/http.js';
import { createOAuthSignIn } from '../shared/oauth.js';
import { createConnectionMethods } from '../shared/provider.js';
import { getBot, getBotPermissions } from '../shared/roles.js';

import { fetchGitea, GiteaError, sendGiteaRequest } from './api.js';
import { createPullRequestAccess } from './pull-requests.js';
import { registerGiteaRoutes } from './routes.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  getPassword,
  getSettingKeys,
  isLimitedToRepository,
  markRepositoryTokensUnlimited,
  summarizeConnection,
} from './settings.js';

/**
 * The Gitea and Forgejo adapter. Neither can mint a token limited to a role, so the site has two
 * bot accounts, one with write access to the repository and one with read access, whose passwords
 * the service keeps. It mints a token per session with the bot of the user’s role, limited to the
 * repository where the instance can, as Forgejo can, and deletes it once it’s no longer handed out,
 * as these tokens don’t expire on their own. People with an account on the instance can also sign
 * in through an OAuth application.
 * @import { Database, DataKeys } from '../../types.js';
 * @import { GitProvider, IssuedToken, ProviderConnection } from '../../core/git-provider.js';
 * @import { GroupVisibility, RepositoryAccess } from '../../core/git-provider.js';
 * @import { GiteaConfig } from './settings.js';
 */

/**
 * How long a minted token is handed out, after which it’s revoked and the CMS gets a new one.
 */
export const HANDOUT_LIFETIME = 60 * 60 * 1000;

/**
 * How old a token the service no longer knows of must be before the sweep deletes it, so a token
 * being minted, not yet recorded, is left alone.
 */
const SWEEP_GRACE_PERIOD = 5 * 60 * 1000;

/**
 * Most tokens listed or deleted in one sweep. Workers on the Free plan may make 50 outgoing
 * requests per invocation, and the revocations before the sweep take some.
 */
const SWEEP_LIMIT = 20;

/**
 * Most tokens listed per page.
 */
const PAGE_SIZE = 50;

/**
 * Token scopes by bot. Editorial Workflow keeps an entry’s status as a label, which takes the issue
 * scope.
 * @type {Record<'editor' | 'viewer', string[]>}
 */
export const BOT_SCOPES = {
  editor: ['write:repository', 'write:issue'],
  viewer: ['read:repository', 'read:issue'],
};

/**
 * Scopes asked of someone signing in with their own account. Forgejo doesn’t limit OAuth tokens to
 * them yet.
 */
const OAUTH_SCOPES = 'read:user write:repository write:issue';

/**
 * A username or organization name on Gitea and Forgejo.
 */
const NAME_REGEX = /^[\w.-]{1,40}$/;

/**
 * Get the start of the names of the tokens minted for a site, so a sweep only deletes this site’s,
 * should a bot account be shared after all.
 * @param {string} siteId Site ID.
 * @returns {string} Prefix.
 */
export const getTokenPrefix = (siteId) =>
  `sveltia-cms-additions-${siteId.replaceAll('-', '').slice(0, 8)}-`;

/**
 * Create the access to the site’s bot accounts.
 * @param {GiteaConfig} config Connection.
 * @returns {{ getBotAuth: (bot: 'editor' | 'viewer') => { login: string, auth: string },
 * deleteToken: (bot: 'editor' | 'viewer', token: string) => Promise<boolean> }} Access.
 */
const createBotAccess = (config) => {
  /**
   * Get a bot’s username and `Authorization` header value.
   * @param {'editor' | 'viewer'} bot Bot.
   * @returns {{ login: string, auth: string }} Credentials.
   */
  const getBotAuth = (bot) => {
    const { login } = config[bot];

    return { login, auth: toBasicAuth(login, getPassword(config, bot)) };
  };

  /**
   * Delete a token by its name or ID.
   * @param {'editor' | 'viewer'} bot Bot it belongs to.
   * @param {string} token Name or ID.
   * @returns {Promise<boolean>} Whether it’s gone, deleted now or already.
   */
  const deleteToken = async (bot, token) => {
    const { login, auth } = getBotAuth(bot);
    const response = await sendGiteaRequest(
      config.url,
      `/api/v1/users/${encodeURIComponent(login)}/tokens/${encodeURIComponent(token)}`,
      { method: 'DELETE', auth },
    );

    return response.ok || response.status === 404;
  };

  return { getBotAuth, deleteToken };
};

/**
 * Delete the tokens of the site’s bots that the service no longer knows of, e.g. after a re-key,
 * or one minted while recording it failed.
 * @param {object} args Arguments.
 * @param {string} args.url URL of the instance.
 * @param {string} args.prefix Start of the names of the site’s tokens.
 * @param {ReturnType<typeof createBotAccess>} args.bots Access to the bots.
 * @param {(tokenId: string) => boolean} isKnown Function that tells whether the service knows of a
 * token.
 * @returns {Promise<void>}
 */
const sweepTokens = async ({ url, prefix, bots }, isKnown) => {
  let budget = SWEEP_LIMIT;

  // eslint-disable-next-line no-restricted-syntax
  for (const bot of /** @type {const} */ (['editor', 'viewer'])) {
    const { login, auth } = bots.getBotAuth(bot);

    /** @type {number[]} */
    const orphans = [];

    // Every page is listed before deleting, which would move later tokens onto pages already
    // listed
    for (let page = 1; budget > 0; page += 1) {
      budget -= 1;

      /** @type {{ id: number, name: string, created_at?: string }[]} */
      // eslint-disable-next-line no-await-in-loop
      const tokens = await fetchGitea(
        url,
        `/users/${encodeURIComponent(login)}/tokens?page=${page}&limit=${PAGE_SIZE}`,
        { auth },
      );

      tokens.forEach(({ id, name: tokenName, created_at: createdAt }) => {
        if (
          tokenName.startsWith(prefix) &&
          !isKnown(tokenName.slice(prefix.length)) &&
          // A token without a date is taken to be old
          (!createdAt || Date.parse(createdAt) < Date.now() - SWEEP_GRACE_PERIOD)
        ) {
          orphans.push(id);
        }
      });

      if (tokens.length < PAGE_SIZE) {
        break;
      }
    }

    // eslint-disable-next-line no-restricted-syntax
    for (const id of orphans) {
      if (budget <= 0) {
        return;
      }

      budget -= 1;
      // eslint-disable-next-line no-await-in-loop
      await bots.deleteToken(bot, String(id));
    }
  }
};

/**
 * Create the sign-in with the instance, through the OAuth application of the connection.
 * @param {GitProvider} provider Provider.
 * @param {GiteaConfig} config Connection.
 * @returns {NonNullable<ProviderConnection['signIn']>} Sign-in.
 */
const createSignIn = (provider, config) => {
  const { url } = config;

  return createOAuthSignIn(provider, config, {
    authorizePath: '/login/oauth/authorize',
    tokenPath: '/login/oauth/access_token',
    encoding: 'json',
    label: 'The Git host',
    defaultLifetime: 60 * 60,
    scope: OAUTH_SCOPES,
    requireClientSecret: true,
    /**
     * Get the user a token belongs to.
     * @param {string} accessToken Access token.
     * @returns {Promise<{ id: string, login: string, name: string | null }>} User.
     */
    getUser: async (accessToken) => {
      /** @type {{ id: number, login: string, full_name?: string }} */
      const user = await fetchGitea(url, '/user', { auth: `Bearer ${accessToken}` });

      return { id: String(user.id), login: user.login, name: user.full_name || null };
    },
    /**
     * Revoke the user’s authorization. Neither Gitea nor Forgejo can be asked to, so the service
     * only forgets the refresh token, and the access token expires within an hour; the user can
     * revoke the authorization in their settings on the instance.
     * @returns {Promise<boolean>} `true`.
     */
    revokeGrant: async () => true,
  });
};

/**
 * Create the connection to an instance.
 * @param {GitProvider} provider Provider.
 * @param {GiteaConfig} config Connection.
 * @param {Database} db Database, where a lost limit on tokens is recorded.
 * @param {string} siteId Site ID, which the names of the minted tokens start with.
 * @returns {ProviderConnection & {
 * revokeIssuedToken: (tokenId: string, role: string) => Promise<boolean> }} Connection.
 */
const createConnection = (provider, config, db, siteId) => {
  const { url, owner, name } = config;
  const repository = `${owner}/${name}`;
  const prefix = getTokenPrefix(siteId);
  const bots = createBotAccess(config);
  const { getBotAuth } = bots;

  /**
   * Ask the instance whether someone belongs to an organization, as the editor bot.
   * @param {string} org Organization.
   * @param {string} login Username.
   * @param {string} auth The editor bot’s `Authorization` header value.
   * @returns {Promise<Response>} Response: 204 for a member, 404 for someone who isn’t, or a
   * redirect to the public members if the bot doesn’t belong to the organization.
   */
  const askMembership = (org, login, auth) =>
    sendGiteaRequest(
      url,
      `/api/v1/orgs/${encodeURIComponent(org)}/members/${encodeURIComponent(login)}`,
      { auth },
    );

  return {
    repository,
    getPermissions: getBotPermissions,
    /**
     * Run a task with access to the repository’s pull requests, as the editor bot.
     * @template T
     * @param {(pullRequests: import('../../core/git-provider.js').PullRequestAccess) =>
     * Promise<T>} task Task.
     * @returns {Promise<T>} What the task returns.
     */
    usePullRequests: (task) =>
      task(createPullRequestAccess({ url, repository, auth: getBotAuth('editor').auth })),
    /**
     * Mint a token for a role with its bot, named after the ID the service records it under. If a
     * token asked to be limited to the repository isn’t limited at all, e.g. as Forgejo before 15
     * ignores the limit, it’s handed out as on Gitea, so nobody is locked out, and the connection
     * records that tokens can’t be limited. One limited to something else is deleted.
     * @param {string} role Role.
     * @param {{ tokenId: string }} args Arguments.
     * @returns {Promise<IssuedToken>} Token.
     * @throws {GiteaError} If the instance limited the token to something else.
     */
    issueToken: async (role, { tokenId }) => {
      const bot = getBot(role);
      const { login, auth } = getBotAuth(bot);

      // Unless the instance was found not to limit tokens, as on Gitea
      const limited = config.repositoryTokens !== false;
      /** @type {{ sha1: string, repositories?: { owner: string, name: string }[] | null }} */
      const created = await fetchGitea(url, `/users/${encodeURIComponent(login)}/tokens`, {
        method: 'POST',
        auth,
        body: {
          name: `${prefix}${tokenId}`,
          scopes: BOT_SCOPES[bot],
          ...(limited ? { repositories: [{ owner, name }] } : {}),
        },
      });

      if (limited && !created.repositories?.length) {
        // eslint-disable-next-line no-console
        console.warn(
          'The Git host didn’t limit a token to the repository, so tokens can reach whatever ' +
            'the bots can.',
        );
        await markRepositoryTokensUnlimited(db, provider.id, config);
      } else if (limited && !isLimitedToRepository(created, { owner, name })) {
        // If this fails, the sweep deletes it, as it’s never recorded
        await bots.deleteToken(bot, `${prefix}${tokenId}`).catch(() => false);

        throw new GiteaError(
          201,
          'The Git host didn’t limit the token to the repository. An admin needs to save the ' +
            'connection again.',
        );
      }

      return {
        token: created.sha1,
        expiresAt: new Date(Date.now() + HANDOUT_LIFETIME).toISOString(),
        repository,
        permissions: getBotPermissions(role),
      };
    },
    /**
     * Revoke a token the service minted, by its name.
     * @param {string} tokenId ID the service recorded it under.
     * @param {string} role Role it was minted for.
     * @returns {Promise<boolean>} Whether it’s no longer usable.
     */
    revokeIssuedToken: (tokenId, role) =>
      bots.deleteToken(getBot(role), `${prefix}${tokenId}`).catch(() => false),
    /**
     * Delete the tokens of the site’s bots that the service no longer knows of.
     * @param {(tokenId: string) => boolean} isKnown Function that tells whether the service knows
     * of a token.
     * @returns {Promise<void>}
     */
    sweepTokens: (isKnown) => sweepTokens({ url, prefix, bots }, isKnown),
    /**
     * Look a user up by name.
     * @param {string} login Username.
     * @returns {Promise<{ id: string, login: string } | null>} User.
     */
    findUser: async (login) => {
      /** @type {{ id: number, login: string } | null} */
      const user = await nullIfNotFound(
        fetchGitea(url, `/users/${encodeURIComponent(login)}`, {
          auth: getBotAuth('viewer').auth,
        }),
      );

      return user ? { id: String(user.id), login: user.login } : null;
    },
    /**
     * Get what a user can do in the repository. Only an admin of the repository may ask for someone
     * else’s permission, which the editor bot mustn’t be, so the users who can be assigned to
     * issues are read instead: everyone who can push, found by ID, plus, for an organization’s
     * repository, the members of its teams that can only read issues or pull requests, who can’t be
     * told apart from them.
     * @param {{ id: string }} user User.
     * @returns {Promise<RepositoryAccess | 'undetermined' | null>} Access, `undetermined` for
     * someone listed on an organization’s repository, who may or may not push, or `null` if the
     * instance couldn’t be asked.
     */
    getRepositoryAccess: async ({ id }) => {
      try {
        const { auth } = getBotAuth('editor');
        const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
        /** @type {{ id: number }[]} */
        const assignees = await fetchGitea(url, `${path}/assignees`, { auth });

        if (!assignees.some((assignee) => String(assignee.id) === id)) {
          return 'read';
        }

        // The teams of a repository a user owns can’t be listed, as there are none
        const { status } = await sendGiteaRequest(url, `/api/v1${path}/teams`, { auth });

        if (status === 405) {
          return 'write';
        }

        return status === 429 || status >= 500 ? null : 'undetermined';
      } catch {
        return null;
      }
    },
    /**
     * Get what a user can do in the repository, asked with their own token.
     * @param {string} accessToken The user’s access token.
     * @returns {Promise<RepositoryAccess | 'rejected' | null>} Access, `rejected` if the token
     * itself is refused, or `null` if it can’t be told.
     */
    getOwnRepositoryAccess: async (accessToken) => {
      try {
        const response = await sendGiteaRequest(
          url,
          `/api/v1/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`,
          { auth: `Bearer ${accessToken}` },
        );

        // A token that’s refused, e.g. as the user was deactivated or revoked the authorization
        if (response.status === 401) {
          return 'rejected';
        }

        // A repository they can’t see isn’t found
        if ([403, 404].includes(response.status)) {
          return 'none';
        }

        if (!response.ok) {
          return null;
        }

        /** @type {{ permissions?: { push?: boolean } }} */
        const { permissions } = await response.json();

        if (typeof permissions?.push !== 'boolean') {
          return null;
        }

        return permissions.push ? 'write' : 'read';
      } catch {
        return null;
      }
    },
    /**
     * Check whether someone belongs to an organization, as the editor bot sees it: every member if
     * the bot belongs to the organization, the public members otherwise, as the instance sends a
     * non-member to the public list.
     * @param {string} org Organization.
     * @param {string} login Username.
     * @returns {Promise<boolean | null>} Result, or `null` if the instance couldn’t tell, e.g. while
     * it’s down, which mustn’t count as having left the organization.
     */
    isGroupMember: async (org, login) => {
      try {
        const response = await askMembership(org, login, getBotAuth('editor').auth);

        if (response.status === 204) {
          return true;
        }

        if (response.status === 404) {
          return false;
        }

        if (![302, 303].includes(response.status)) {
          return null;
        }

        const publicMember = await sendGiteaRequest(
          url,
          `/api/v1/orgs/${encodeURIComponent(org)}/public_members/${encodeURIComponent(login)}`,
          { auth: getBotAuth('editor').auth },
        );

        if (publicMember.status === 204) {
          return true;
        }

        return publicMember.status === 404 ? false : null;
      } catch {
        return null;
      }
    },
    /**
     * Check which members of an organization the editor bot can see: every member if it belongs to
     * the organization, the public members otherwise, and none of an organization it can’t see,
     * e.g. a private one or a missing one. The instance doesn’t find a non-member asking about
     * themselves, so whether the bot can see the organization is asked separately.
     * @param {string} org Organization.
     * @returns {Promise<GroupVisibility | null>} Result, or `null` if the instance couldn’t tell.
     */
    getGroupVisibility: async (org) => {
      try {
        const { login, auth } = getBotAuth('editor');
        const response = await askMembership(org, login, auth);

        if (response.status === 204) {
          return 'all';
        }

        if (![302, 303, 404].includes(response.status)) {
          return null;
        }

        const orgResponse = await sendGiteaRequest(url, `/api/v1/orgs/${encodeURIComponent(org)}`, {
          auth,
        });

        if (orgResponse.ok) {
          return 'public';
        }

        return orgResponse.status === 404 ? 'none' : null;
      } catch {
        return null;
      }
    },
    signIn: createSignIn(provider, config),
  };
};

/**
 * Create the adapter of Gitea or Forgejo, whose APIs are the same. The provider’s ID names the
 * Sveltia CMS backend the tokens are used with, `gitea` or `forgejo`.
 * @param {{ id: 'gitea' | 'forgejo', label: string }} args Arguments.
 * @returns {GitProvider} Adapter.
 */
const createGiteaProvider = ({ id, label }) => {
  const settingKeys = getSettingKeys(id);

  /** @type {GitProvider} */
  const provider = {
    id,
    label,
    tokensExpire: false,
    /**
     * Check whether a string can be a username.
     * @param {string} login String.
     * @returns {boolean} Result.
     */
    isValidLogin: (login) => NAME_REGEX.test(login),
    groupRule: {
      type: `${id}_org`,
      label: 'organization',
      /**
       * Check whether a string can name an organization.
       * @param {string} org String.
       * @returns {boolean} Result.
       */
      isValidName: (org) => NAME_REGEX.test(org),
      normalize: normalizeGroupName,
      // The service can see the members of the repository’s owner, whom the editor bot belongs to
      // as a collaborator or a member
      isConnected: ownsRepository,
    },
    ...createConnectionMethods({
      id,
      /**
       * Get the connection, without its secrets.
       * @param {Database} db Database.
       * @returns {ReturnType<typeof getConnectionInfo>} Connection, if it’s set up.
       */
      getConnectionInfo: (db) => getConnectionInfo(db, id),
      /**
       * Get the connection with its secrets.
       * @param {Database} db Database.
       * @param {DataKeys} keys Keys derived from the data key.
       * @returns {ReturnType<typeof getConnectionConfig>} Connection.
       */
      getConnectionConfig: (db, keys) => getConnectionConfig(db, keys, id),
      summarizeConnection,
      /**
       * Get the repository.
       * @param {import('./settings.js').GiteaConnectionInfo} info Connection.
       * @returns {string} Repository, as `owner/name`.
       */
      getRepositoryOf: (info) => `${info.owner}/${info.name}`,
      /**
       * Create the connection, whose minted tokens are named after the site.
       * @param {GiteaConfig} config Connection.
       * @param {Database} db Database.
       * @returns {Promise<ProviderConnection>} Connection.
       */
      createConnection: async (config, db) =>
        createConnection(provider, config, db, await getSiteId(db)),
      settingKeys,
    }),
    /**
     * Revoke a minted token, which takes its bot’s password, so the connection.
     * @param {string} _token Token.
     * @param {import('../../core/git-provider.js').RevokeContext} context Context.
     * @returns {Promise<boolean>} Whether it’s no longer usable.
     */
    revokeToken: async (_token, { tokenId, role, connection }) =>
      connection
        ? /** @type {ReturnType<typeof createConnection>} */ (connection).revokeIssuedToken(
            tokenId,
            role,
          )
        : false,
    /**
     * Register the routes that set up and manage the connection.
     * @param {import('hono').Hono<import('../../types.js').AppEnv>} app App.
     * @param {import('../../types.js').Platform} platform Platform services.
     * @returns {void}
     */
    registerRoutes: (app, platform) => registerGiteaRoutes(app, platform, provider),
  };

  return provider;
};

/**
 * The Gitea adapter.
 */
export const gitea = createGiteaProvider({ id: 'gitea', label: 'Gitea' });

/**
 * The Forgejo adapter.
 */
export const forgejo = createGiteaProvider({ id: 'forgejo', label: 'Forgejo' });
