import { deleteSettings } from '../../core/store/settings.js';
import { normalizeGroupName, ownsRepository } from '../shared/groups.js';
import { nullIfNotFound } from '../shared/http.js';

import { fetchGitHub, GitHubError } from './api.js';
import {
  mintInstallationToken,
  revokeInstallationToken,
  toInstallationArgs,
  withInstallationToken,
} from './app.js';
import {
  exchangeCode,
  findUserByLogin,
  getAuthenticatedUser,
  getAuthorizeUrl,
  isOrganizationMember,
  refreshTokens,
  revokeUserGrant,
} from './oauth.js';
import {
  isSkippingPreviewPermissions,
  PREVIEW_PERMISSIONS,
  setPreviewPermissionsRefused,
  withoutPreviewPermissions,
} from './permissions.js';
import { createPullRequestAccess, PULL_REQUEST_PERMISSIONS } from './pull-requests.js';
import { registerGitHubRoutes } from './routes.js';
import {
  getGitHubAppInfo,
  getGitHubConfig,
  getGitHubInstallation,
  GITHUB_SETTINGS,
  updateInstallationName,
} from './settings.js';

/**
 * The GitHub adapter: a GitHub App, created from a manifest and installed on the site’s
 * repository, mints a token per request with the user’s role, and signs people in with GitHub.
 * @import { Database } from '../../types.js';
 * @import { GitProvider, ProviderConnection } from '../../core/git-provider.js';
 * @import { GitHubConfig } from './settings.js';
 */

/**
 * Repository permissions of an installation token, by role. GitHub enforces them, so a viewer’s
 * token can’t write whatever the client does. `workflows`, `administration`, `secrets` and
 * `actions` are never requested.
 * @type {Record<string, Record<string, string>>}
 */
const ROLE_PERMISSIONS = {
  viewer: {
    contents: 'read',
    metadata: 'read',
    pull_requests: 'read',
    statuses: 'read',
    ...PREVIEW_PERMISSIONS,
  },
  editor: {
    contents: 'write',
    metadata: 'read',
    pull_requests: 'write',
    statuses: 'read',
    ...PREVIEW_PERMISSIONS,
  },
  admin: {
    contents: 'write',
    metadata: 'read',
    pull_requests: 'write',
    statuses: 'read',
    ...PREVIEW_PERMISSIONS,
  },
};

/**
 * Get what a user can do in a repository, by the ID of the user, whose username may have changed
 * since it was recorded, and may even be someone else’s by now.
 * @param {string} token Installation token with `metadata: read`.
 * @param {string} repository Repository, as `owner/name`.
 * @param {{ id: string, login: string }} user User.
 * @returns {Promise<import('../../core/git-provider.js').RepositoryAccess | null>} Access, or `null`
 * if it can’t be told.
 */
const getUserAccess = async (token, repository, { id, login }) => {
  const auth = `Bearer ${token}`;
  const path = repository.split('/').map(encodeURIComponent).join('/');

  /**
   * Ask for the permission of a username.
   * @param {string} name Username.
   * @returns {Promise<{ permission: string, user: { id: number } | null } | null>} Permission, or
   * `null` if there’s no such user.
   */
  const askPermission = (name) =>
    nullIfNotFound(
      fetchGitHub(`/repos/${path}/collaborators/${encodeURIComponent(name)}/permission`, { auth }),
    );

  let result = await askPermission(login);

  if (String(result?.user?.id) !== id) {
    /** @type {{ login: string } | null} */
    const user = await nullIfNotFound(fetchGitHub(`/user/${encodeURIComponent(id)}`, { auth }));

    // The account is gone
    if (!user) {
      return 'none';
    }

    result = await askPermission(user.login);

    if (String(result?.user?.id) !== id) {
      return null;
    }
  }

  // GitHub answers `write` for the Maintain role, and `read` for Triage
  const { permission } = /** @type {{ permission: string }} */ (result);

  if (permission === 'admin' || permission === 'write') {
    return 'write';
  }

  return permission === 'read' ? 'read' : 'none';
};

/**
 * Create the connection to GitHub through the app.
 * @param {Database} db Database.
 * @param {GitHubConfig} config App configuration.
 * @returns {ProviderConnection} Connection.
 */
const createConnection = (db, config) => {
  const credentials = { appId: config.id, privateKey: config.privateKey };
  const client = { clientId: config.clientId, clientSecret: config.clientSecret };
  let { installation } = config;

  /**
   * Run a task with a short-lived installation token, revoked right after.
   * @template T
   * @param {Record<string, string>} permissions Permissions.
   * @param {(token: string) => Promise<T>} task Task.
   * @returns {Promise<T>} What the task returns.
   */
  const withToken = (permissions, task) =>
    withInstallationToken(credentials, toInstallationArgs(installation, permissions), ({ token }) =>
      task(token),
    );

  /**
   * Get the permissions of a role’s tokens.
   * @param {string} role Role.
   * @returns {Record<string, string>} Permissions.
   */
  const getPermissions = (role) => {
    const permissions = ROLE_PERMISSIONS[role] ?? ROLE_PERMISSIONS.viewer;

    // Tokens are minted without the preview permissions while the installation refuses them
    return isSkippingPreviewPermissions(installation.id)
      ? withoutPreviewPermissions(permissions)
      : permissions;
  };

  return {
    /**
     * Get the repository, as last known.
     * @returns {string} Repository, as `owner/name`.
     */
    get repository() {
      return `${installation.owner}/${installation.name}`;
    },
    getPermissions,
    /**
     * Mint an installation token for a role, keeping the repository’s name current.
     * @param {string} role Role.
     * @returns {Promise<import('../../core/git-provider.js').IssuedToken>} Token.
     */
    issueToken: async (role) => {
      const permissions = getPermissions(role);

      /**
       * Mint a token with the given permissions.
       * @param {Record<string, string>} requested Permissions.
       * @returns {ReturnType<typeof mintInstallationToken>} Token.
       */
      const mint = (requested) =>
        mintInstallationToken(credentials, toInstallationArgs(installation, requested));

      let minted;

      if (isSkippingPreviewPermissions(installation.id)) {
        // Already left out by `getPermissions`
        minted = await mint(permissions);
      } else {
        try {
          minted = await mint(permissions);
          setPreviewPermissionsRefused(installation.id, false);
        } catch (error) {
          // GitHub refuses permissions the installation hasn’t accepted with a 422, as it does a
          // repository the installation doesn’t include, in which case the second try fails too
          if (!(error instanceof GitHubError && error.providerStatus === 422)) {
            throw error;
          }

          minted = await mint(withoutPreviewPermissions(permissions));
          setPreviewPermissionsRefused(installation.id, true);
        }
      }

      installation = await updateInstallationName(db, installation, minted.repositories);

      return {
        token: minted.token,
        expiresAt: new Date(minted.expiresAt).toISOString(),
        repository: `${installation.owner}/${installation.name}`,
        permissions: minted.permissions,
      };
    },
    /**
     * Look a GitHub user up by name, with an installation token, which has a far higher rate limit
     * than an anonymous request from a shared address.
     * @param {string} login Username.
     * @returns {Promise<{ id: string, login: string } | null>} User.
     */
    findUser: async (login) => {
      const user = await withToken({ metadata: 'read' }, (token) => findUserByLogin(login, token));

      return user ? { id: String(user.id), login: user.login } : null;
    },
    /**
     * Get what a user can do in the repository, with a token that can read its metadata.
     * @param {{ id: string, login: string }} user User.
     * @returns {Promise<import('../../core/git-provider.js').RepositoryAccess | null>} Access, or
     * `null` if GitHub couldn’t tell.
     */
    getRepositoryAccess: async (user) => {
      try {
        return await withToken({ metadata: 'read' }, (token) =>
          getUserAccess(token, `${installation.owner}/${installation.name}`, user),
        );
      } catch {
        return null;
      }
    },
    /**
     * Check whether someone belongs to an organization, with a token that can read the members.
     * @param {string} org Organization.
     * @param {string} login Username.
     * @returns {Promise<boolean | null>} Result, or `null` if GitHub couldn’t tell, e.g. while it’s
     * down, which mustn’t count as having left the organization.
     */
    isGroupMember: async (org, login) => {
      try {
        return await withToken({ members: 'read' }, (token) =>
          isOrganizationMember(token, org, login),
        );
      } catch {
        return null;
      }
    },
    /**
     * Run a task with access to the repository’s pull requests, through an installation token
     * revoked right after.
     * @template T
     * @param {(pullRequests: import('../../core/git-provider.js').PullRequestAccess) =>
     * Promise<T>} task Task.
     * @returns {Promise<T>} What the task returns.
     */
    usePullRequests: (task) =>
      withToken(PULL_REQUEST_PERMISSIONS, (token) =>
        task(createPullRequestAccess(`${installation.owner}/${installation.name}`, token)),
      ),
    signIn: {
      /**
       * Get the URL that asks the user to authorize the app.
       * @param {{ redirectUri: string, state: string }} args Arguments.
       * @returns {string} URL.
       */
      getAuthorizeUrl: ({ redirectUri, state }) =>
        getAuthorizeUrl({ clientId: client.clientId, redirectUri, state }),
      /**
       * Exchange the code GitHub sent back for the user’s tokens.
       * @param {{ code: string, redirectUri: string }} args Arguments.
       * @returns {Promise<import('../../core/git-provider.js').UserTokens>} Tokens.
       */
      exchangeCode: ({ code, redirectUri }) => exchangeCode({ ...client, code, redirectUri }),
      /**
       * Get the GitHub user a token belongs to.
       * @param {string} accessToken Token.
       * @returns {Promise<{ id: string, login: string, name: string | null }>} User.
       */
      getUser: async (accessToken) => {
        const { id, login, name } = await getAuthenticatedUser(accessToken);

        return { id: String(id), login, name: name ?? null };
      },
      /**
       * Get new tokens with a refresh token.
       * @param {string} refreshToken Refresh token.
       * @returns {Promise<import('../../core/git-provider.js').UserTokens>} Tokens.
       */
      refreshTokens: (refreshToken) => refreshTokens({ ...client, refreshToken }),
      /**
       * Revoke the user’s authorization of the app.
       * @param {string} accessToken One of the user’s tokens.
       * @returns {Promise<boolean>} Whether it’s revoked.
       */
      revokeGrant: (accessToken) => revokeUserGrant({ ...client, accessToken }),
    },
  };
};

/**
 * A GitHub username or organization name.
 */
const NAME_REGEX = /^[a-z\d](?:[a-z\d-]{0,37}[a-z\d])?$/i;

/** @type {GitProvider} */
export const github = {
  id: 'github',
  label: 'GitHub',
  // The codes GitHub’s adapter answered with before there were other providers, which the CMS knows
  errorCodes: {
    provider_error: 'github_error',
    provider_account_taken: 'github_account_taken',
    provider_not_set_up: 'github_app_not_set_up',
    invalid_provider_login: 'invalid_github_login',
    provider_user_not_found: 'github_user_not_found',
    rule_group_not_connected: 'rule_org_not_installed',
  },
  /**
   * Check whether a string can be a GitHub username.
   * @param {string} login String.
   * @returns {boolean} Result.
   */
  isValidLogin: (login) => NAME_REGEX.test(login),
  groupRule: {
    type: 'github_org',
    label: 'organization',
    /**
     * Check whether a string can name an organization.
     * @param {string} org String.
     * @returns {boolean} Result.
     */
    isValidName: (org) => NAME_REGEX.test(org),
    normalize: normalizeGroupName,
    // The app can only see the members of the organization it’s installed on, the repository’s
    // owner
    isConnected: ownsRepository,
  },
  /**
   * Get the repository the app is installed on.
   * @param {Database} db Database.
   * @returns {Promise<string | null>} Repository, as `owner/name`.
   */
  getRepository: async (db) => {
    const installation = await getGitHubInstallation(db);

    return installation ? `${installation.owner}/${installation.name}` : null;
  },
  /**
   * Get the app and its installation, for the setup wizard.
   * @param {Database} db Database.
   * @returns {Promise<Record<string, any>>} Status.
   */
  getSetupStatus: async (db) => {
    const [app, installation] = await Promise.all([
      getGitHubAppInfo(db),
      getGitHubInstallation(db),
    ]);

    return {
      github_app: app ? { slug: app.slug, owner: app.owner, html_url: app.htmlUrl } : null,
      installation: installation ? { owner: installation.owner, name: installation.name } : null,
    };
  },
  /**
   * Get the connection through the app, if it’s registered and installed.
   * @param {Database} db Database.
   * @param {import('../../types.js').DataKeys} keys Keys derived from the data key.
   * @returns {Promise<ProviderConnection | null>} Connection.
   */
  connect: async (db, keys) => {
    const config = await getGitHubConfig(db, keys);

    return config ? createConnection(db, config) : null;
  },
  /**
   * Forget the app, which can’t be used without its private key, so it has to be set up again.
   * @param {Database} db Database.
   * @returns {Promise<void>}
   */
  forgetConnection: (db) => deleteSettings(db, [GITHUB_SETTINGS.app, GITHUB_SETTINGS.installation]),
  /**
   * Revoke an installation token, which can revoke itself.
   * @param {string} token Token.
   * @returns {Promise<boolean>} Whether it’s no longer usable.
   */
  revokeToken: (token) => revokeInstallationToken(token),
  /**
   * Register the routes that set up and manage the app.
   * @param {import('hono').Hono<import('../../types.js').AppEnv>} app App.
   * @param {import('../../types.js').Platform} platform Platform services.
   * @returns {void}
   */
  registerRoutes: (app, platform) => registerGitHubRoutes(app, platform),
};
