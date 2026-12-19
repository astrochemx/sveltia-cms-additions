import { normalizeGroupName } from '../shared/groups.js';
import { createOAuthSignIn } from '../shared/oauth.js';
import { createConnectionMethods } from '../shared/provider.js';
import { getBot, getBotPermissions } from '../shared/roles.js';

import { encodePath, fetchGitLab, sendGitLabRequest } from './api.js';
import { createPullRequestAccess } from './pull-requests.js';
import { createTokenRotation, getRotationDueAt } from './rotation.js';
import { registerGitLabRoutes } from './routes.js';
import {
  getConnectionConfig,
  getConnectionInfo,
  getToken,
  GITLAB_SETTINGS,
  summarizeConnection,
} from './settings.js';

/**
 * The GitLab adapter. GitLab can’t mint a token limited to a role on request, so the admin gives
 * the service a token per role, e.g. a project access token or a service account’s personal access
 * token: one with the Developer role, which editors and admins get, and one with the Reporter role,
 * for viewers. Everyone with the role shares it, so the service rotates it, with the token itself,
 * whenever someone loses access, and every week. People with a GitLab account can also sign in
 * through an OAuth application.
 * @import { Database, DataKeys } from '../../types.js';
 * @import { GitProvider, IssuedToken, ProviderConnection } from '../../core/git-provider.js';
 * @import { GroupVisibility } from '../../core/git-provider.js';
 * @import { GitLabConfig } from './settings.js';
 * @see ./rotation.js
 */

/**
 * How long a stored token is handed out before the CMS asks for it again, so the user’s access is
 * checked again before long, and a rotated token is picked up.
 */
export const HANDOUT_LIFETIME = 60 * 60 * 1000;

/**
 * Scopes asked of someone signing in with their own account.
 */
const OAUTH_SCOPES = 'api read_user';

/**
 * A GitLab username.
 */
const LOGIN_REGEX = /^[\w.][\w.-]{0,254}$/;

/**
 * A group path, which may be nested, e.g. `group/sub`.
 */
const GROUP_REGEX = /^[\w.-]+(?:\/[\w.-]+)*$/;

/**
 * Create the sign-in with GitLab, through the OAuth application of the connection.
 * @param {GitProvider} provider Provider.
 * @param {GitLabConfig} config Connection.
 * @returns {NonNullable<ProviderConnection['signIn']>} Sign-in.
 */
const createSignIn = (provider, config) => {
  const { url } = config;

  return createOAuthSignIn(provider, config, {
    authorizePath: '/oauth/authorize',
    tokenPath: '/oauth/token',
    encoding: 'form',
    label: 'GitLab',
    defaultLifetime: 2 * 60 * 60,
    scope: OAUTH_SCOPES,
    /**
     * Get the user a token belongs to.
     * @param {string} accessToken Access token.
     * @returns {Promise<{ id: string, login: string, name: string | null }>} User.
     */
    getUser: async (accessToken) => {
      /** @type {{ id: number, username: string, name?: string }} */
      const user = await fetchGitLab(url, '/user', { bearer: accessToken });

      return { id: String(user.id), login: user.username, name: user.name || null };
    },
    /**
     * Revoke the user’s authorization, with one of their tokens.
     * @param {string} accessToken Access token.
     * @returns {Promise<boolean>} Whether it’s revoked.
     */
    revokeGrant: async (accessToken) => {
      if (!config.clientId || !config.clientSecret) {
        return false;
      }

      const response = await sendGitLabRequest(url, '/oauth/revoke', {
        method: 'POST',
        form: {
          client_id: config.clientId,
          client_secret: config.clientSecret,
          token: accessToken,
        },
      }).catch(() => null);

      return !!response?.ok;
    },
  });
};

/**
 * Create the connection to GitLab.
 * @param {GitProvider} provider Provider.
 * @param {Database} db Database, where rotated tokens are saved.
 * @param {DataKeys} keys Keys derived from the data key.
 * @param {GitLabConfig} config Connection.
 * @returns {ProviderConnection} Connection.
 */
const createConnection = (provider, db, keys, config) => {
  // A copy, which a rotation updates
  const current = { ...config };
  const { url } = current;
  const rotateOnce = createTokenRotation(db, keys, current);

  /**
   * Look a user up by username.
   * @param {string} login Username.
   * @returns {Promise<{ id: string, login: string } | null>} User.
   */
  const findUser = async (login) => {
    /** @type {{ id: number, username: string }[]} */
    const users = await fetchGitLab(url, `/users?username=${encodeURIComponent(login)}`, {
      token: current.editorToken,
    });
    const user = users.find(({ username }) => username.toLowerCase() === login.toLowerCase());

    return user ? { id: String(user.id), login: user.username } : null;
  };

  return {
    repository: current.project,
    getPermissions: getBotPermissions,
    /**
     * Run a task with access to the project’s merge requests, with the editor’s stored token.
     * @template T
     * @param {(pullRequests: import('../../core/git-provider.js').PullRequestAccess) =>
     * Promise<T>} task Task.
     * @returns {Promise<T>} What the task returns.
     */
    usePullRequests: (task) =>
      task(
        createPullRequestAccess({
          url,
          projectId: current.projectId,
          token: getToken(current, 'editor'),
        }),
      ),
    /**
     * Get the stored token of a role, handed out for a while.
     * @param {string} role Role.
     * @returns {Promise<IssuedToken>} Token.
     */
    issueToken: async (role) => {
      const bot = getBot(role);
      const { expiresAt } = current[bot];

      return {
        token: getToken(current, bot),
        expiresAt: new Date(
          Math.min(Date.now() + HANDOUT_LIFETIME, expiresAt ? Date.parse(expiresAt) : Infinity),
        ).toISOString(),
        repository: current.project,
        permissions: getBotPermissions(role),
      };
    },
    /**
     * Rotate the tokens of some roles.
     * @param {string[]} roles Roles.
     * @returns {Promise<void>}
     */
    rotateTokens: async (roles) => {
      const bots = [...new Set(roles.map(getBot))];

      // One after the other, so a failure leaves the other rotated and saved
      // eslint-disable-next-line no-restricted-syntax
      for (const bot of bots) {
        // eslint-disable-next-line no-await-in-loop
        await rotateOnce(bot);
      }
    },
    /**
     * Rotate the tokens due on the schedule.
     * @returns {Promise<void>}
     */
    rotateDueTokens: async () => {
      // eslint-disable-next-line no-restricted-syntax
      for (const bot of /** @type {const} */ (['editor', 'viewer'])) {
        if (getRotationDueAt(current[bot]) <= Date.now()) {
          // eslint-disable-next-line no-await-in-loop
          await rotateOnce(bot);
        }
      }
    },
    /**
     * Get when the next token is due to be rotated on the schedule.
     * @returns {number} Time.
     */
    getNextRotationAt: () =>
      Math.min(getRotationDueAt(current.editor), getRotationDueAt(current.viewer)),
    findUser,
    /**
     * Check whether someone belongs to a group, or any group above it, as the editor token sees
     * it.
     * @param {string} group Group path.
     * @param {string} login Username.
     * @returns {Promise<boolean | null>} Result, or `null` if GitLab couldn’t tell.
     */
    isGroupMember: async (group, login) => {
      try {
        const user = await findUser(login);

        if (!user) {
          return false;
        }

        const response = await sendGitLabRequest(
          url,
          `/api/v4/groups/${encodePath(group)}/members/all/${user.id}`,
          { token: current.editorToken },
        );

        if (response.ok) {
          return true;
        }

        return response.status === 404 ? false : null;
      } catch {
        return null;
      }
    },
    /**
     * Check whether the editor token can see who belongs to a group. A project access token’s bot
     * belongs to the project only, so GitLab doesn’t let it see the members of a private group the
     * project is in.
     * @param {string} group Group path.
     * @returns {Promise<GroupVisibility | null>} Result, or `null` if GitLab couldn’t tell.
     */
    getGroupVisibility: async (group) => {
      try {
        const response = await sendGitLabRequest(
          url,
          `/api/v4/groups/${encodePath(group)}/members?per_page=1`,
          { token: current.editorToken },
        );

        if (response.ok) {
          return 'all';
        }

        return [403, 404].includes(response.status) ? 'none' : null;
      } catch {
        return null;
      }
    },
    signIn: createSignIn(provider, current),
  };
};

/** @type {GitProvider} */
export const gitlab = {
  id: 'gitlab',
  label: 'GitLab',
  tokenModel: 'stored',
  /**
   * Check whether a string can be a GitLab username.
   * @param {string} login String.
   * @returns {boolean} Result.
   */
  isValidLogin: (login) => LOGIN_REGEX.test(login),
  groupRule: {
    type: 'gitlab_group',
    label: 'group',
    /**
     * Check whether a string can be a group path.
     * @param {string} group String.
     * @returns {boolean} Result.
     */
    isValidName: (group) => GROUP_REGEX.test(group),
    normalize: normalizeGroupName,
    /**
     * Check whether the service can see who belongs to a group: one the project is in, at any
     * level, whose members the editor token can list.
     * @param {string} group Group.
     * @param {string | null} repository Project path.
     * @returns {boolean} Result.
     */
    isConnected: (group, repository) =>
      !!repository?.toLowerCase().startsWith(`${group.toLowerCase()}/`),
  },
  ...createConnectionMethods({
    id: 'gitlab',
    getConnectionInfo,
    getConnectionConfig,
    summarizeConnection,
    /**
     * Get the project.
     * @param {import('./settings.js').GitLabConnectionInfo} info Connection.
     * @returns {string} Project path.
     */
    getRepositoryOf: (info) => info.project,
    /**
     * Create the connection.
     * @param {GitLabConfig} config Connection.
     * @param {Database} db Database.
     * @param {DataKeys} keys Keys derived from the data key.
     * @returns {ProviderConnection} Connection.
     */
    createConnection: (config, db, keys) => createConnection(gitlab, db, keys, config),
    settingKeys: GITLAB_SETTINGS,
  }),
  /**
   * Stored tokens are rotated rather than revoked; see `stored-tokens.js`.
   * @returns {Promise<boolean>} `false`.
   */
  revokeToken: async () => false,
  /**
   * Register the routes that set up and manage the connection.
   * @param {import('hono').Hono<import('../../types.js').AppEnv>} app App.
   * @param {import('../../types.js').Platform} platform Platform services.
   * @returns {void}
   */
  registerRoutes: (app, platform) => registerGitLabRoutes(app, platform, gitlab),
};
