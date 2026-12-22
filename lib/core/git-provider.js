import { HttpError } from './http/errors.js';
import { getSetting, setSetting } from './settings.js';

/**
 * The interface between the core and a Git provider, e.g. GitHub. The core only talks to a
 * provider through it; each provider has an adapter under `lib/git/`, which the platform hands to
 * the app. A site uses one provider. See `docs/portability.md` §3.5.
 * @import { Hono } from 'hono';
 * @import { AppEnv, Database, DataKeys, Platform } from '../types.js';
 */

/**
 * A user’s own tokens on the provider, from signing in with it.
 * @typedef {object} UserTokens
 * @property {string} accessToken Access token.
 * @property {string} expiresAt Expiry of the access token, as ISO 8601.
 * @property {string} [refreshToken] Refresh token, which can only be used once.
 * @property {string} [refreshTokenExpiresAt] Expiry of the refresh token, as ISO 8601.
 */

/**
 * A user on the provider.
 * @typedef {object} ProviderUser
 * @property {string} id The provider’s immutable ID of the user, as a string.
 * @property {string} login Username, which can change.
 * @property {string | null} [name] Display name.
 */

/**
 * A token for the site’s repository with a role’s permissions, minted by the service.
 * @typedef {object} IssuedToken
 * @property {string} token Token.
 * @property {string} expiresAt Expiry, as ISO 8601.
 * @property {string} repository Repository, as `owner/name`.
 * @property {Record<string, string>} permissions Permissions granted.
 */

/**
 * Signing in with the provider, as an OAuth client of it.
 * @typedef {object} ProviderSignIn
 * @property {(args: { redirectUri: string, state: string }) => string} getAuthorizeUrl URL that
 * asks the user to authorize the service.
 * @property {(args: { code: string, redirectUri: string }) => Promise<UserTokens>} exchangeCode
 * Exchange the code the provider sent back for the user’s tokens.
 * @property {(accessToken: string) => Promise<ProviderUser>} getUser The user a token belongs to.
 * @property {(refreshToken: string) => Promise<UserTokens>} refreshTokens Get new tokens; throws a
 * {@link ProviderError} with status 400, 401 or 200 if the refresh token is spent or revoked.
 * @property {(accessToken: string) => Promise<boolean>} revokeGrant Revoke the user’s
 * authorization of the service, and with it every token it issued them.
 */

/**
 * The service’s connection to the provider and the site’s repository, once it’s set up, with the
 * secrets it needs.
 * @typedef {object} ProviderConnection
 * @property {string} repository Repository, as `owner/name`, as last known.
 * @property {(role: string) => Record<string, string>} getPermissions Permissions of a role’s
 * tokens.
 * @property {(role: string, args: { tokenId: string }) => Promise<IssuedToken>} issueToken Mint a
 * token for a role. `tokenId` is the ID the service records it under, which a provider whose
 * tokens don’t expire names it after, to find it again; see {@link GitProvider.tokensExpire}.
 * @property {(roles: string[]) => Promise<void>} [rotateTokens] Rotate the stored tokens of some
 * roles, for a provider that keeps a token per role; see {@link GitProvider.tokenModel}. Throws if
 * one couldn’t be rotated.
 * @property {() => Promise<void>} [rotateDueTokens] Rotate the stored tokens due on the provider’s
 * schedule, e.g. a week after the last rotation, or before they expire.
 * @property {() => number | null} [getNextRotationAt] When the next stored token is due to be
 * rotated on the schedule.
 * @property {(isKnown: (tokenId: string) => boolean) => Promise<void>} [sweepTokens] Revoke the
 * tokens the service minted but no longer knows of, e.g. after a re-key, for a provider whose
 * tokens don’t expire. Run with the token revocations.
 * @property {(login: string) => Promise<ProviderUser | null>} findUser Look a user up by name.
 * @property {(user: { id: string, login: string }) => Promise<RepositoryAccess | 'undetermined' |
 * null>} getRepositoryAccess What a user can do in the repository, asked with the service’s own
 * credential, e.g. before publishing for someone who signs in with the provider. `id` is their
 * immutable ID there, and `login` their username as of their last sign-in, which may be out of
 * date. `undetermined` if the provider answered but that credential can’t tell, e.g. on an
 * organization’s repository on Gitea, and `null` if the provider couldn’t be asked.
 * @property {(accessToken: string) => Promise<RepositoryAccess | 'rejected' | null>}
 * [getOwnRepositoryAccess] What a user can do in the repository, asked with their own token, for a
 * provider whose {@link ProviderConnection.getRepositoryAccess} can be `undetermined`; `rejected`
 * if the provider refused the token itself, and `null` if it couldn’t tell.
 * @property {(group: string, login: string) => Promise<boolean | null>} isGroupMember Whether a
 * user belongs to a group, e.g. a GitHub organization, for the sign-up rules; `null` if the
 * provider couldn’t tell.
 * @property {(group: string) => Promise<GroupVisibility | null>} [getGroupVisibility] Which members
 * of a group the service can see, checked with the provider for the sign-up rules, e.g. a GitLab
 * project access token sees none of those of the project’s private groups, and a Gitea bot that
 * isn’t a member of an organization only its public members; `null` if the provider couldn’t
 * tell. Without it, {@link GroupRule.isConnected} decides alone.
 * @property {ProviderSignIn} signIn Signing in with the provider.
 * @property {<T>(task: (pullRequests: PullRequestAccess) => Promise<T>) => Promise<T>}
 * [usePullRequests] Run a task with access to the repository’s pull requests, with an editor’s
 * permissions, e.g. to publish an entry at the time it was scheduled for. A provider that mints
 * tokens mints one for the task and revokes it afterwards. Without it, publishing can’t be
 * scheduled.
 */

/**
 * A pull request, or a merge request on GitLab, as the scheduled publishing reads it.
 * @typedef {object} PullRequestInfo
 * @property {'open' | 'closed' | 'merged'} state State.
 * @property {string} headSha Commit its branch points at.
 * @property {string} headBranch Its branch.
 * @property {string} baseBranch Branch it goes to.
 * @property {boolean} fromRepository Whether its branch is in the repository itself, rather than in
 * a fork.
 * @property {string | null} mergeSha Commit its merge made, once it’s merged.
 */

/**
 * Access to the repository’s pull requests.
 * @typedef {object} PullRequestAccess
 * @property {(number: number) => Promise<PullRequestInfo | null>} get Read a pull request; `null`
 * if there’s none by that number.
 * @property {(number: number, options: { sha: string, method: 'merge' | 'squash', title: string })
 * => Promise<boolean>} merge Merge a pull request, pinned to the commit its branch must still point
 * at; `true` once merged, `false` if the provider refused, e.g. as the branch has moved on, a
 * required check is still running or the pull request has a conflict. Throws a
 * {@link ProviderError} for anything else.
 * @property {(branch: string) => Promise<void>} deleteBranch Delete a branch, e.g. a pull request’s
 * once it’s merged. A branch that’s already gone is no error.
 * @property {() => Promise<string | null>} [checkPinnedMerge] Check that the provider refuses a
 * merge pinned to a commit the branch no longer points at, which an older release of a provider
 * may not, e.g. Gitea before 1.16; `null` if it does, or a message saying what’s needed. Without
 * it, the provider always does.
 */

/**
 * What revoking a token the service minted may need.
 * @typedef {object} RevokeContext
 * @property {string} tokenId ID the service recorded the token under.
 * @property {string} role Role it was minted for.
 * @property {ProviderConnection | null} connection Connection, if it’s set up, for a provider whose
 * tokens don’t expire.
 */

/**
 * Error codes of the core that concern the provider, which an adapter can rename; see
 * {@link getErrorCode}.
 * @typedef {'provider_error' | 'provider_account_taken' | 'provider_not_set_up' |
 * 'invalid_provider_login' | 'provider_user_not_found' | 'rule_group_not_connected'
 * } ProviderErrorCode
 */

/**
 * A user’s access to the repository: they can push to it, only read it, or neither.
 * @typedef {'write' | 'read' | 'none'} RepositoryAccess
 */

/**
 * Which members of a group the service can see: `all` of them, only those whose membership is
 * `public`, or `none`, e.g. of a group it can’t see at all.
 * @typedef {'all' | 'public' | 'none'} GroupVisibility
 */

/**
 * The sign-up rule that creates accounts for members of a group on the provider, e.g. a GitHub
 * organization.
 * @typedef {object} GroupRule
 * @property {string} type Rule type, as stored and sent to the CMS, e.g. `github_org`.
 * @property {string} label What the provider calls a group, for messages, e.g. `organization`.
 * @property {(group: string) => boolean} isValidName Whether a string can name a group.
 * @property {(group: string) => string} normalize The group’s name as stored, e.g. lowercased
 * where names are case-insensitive.
 * @property {(group: string, repository: string | null) => boolean} isConnected Whether the
 * service can check who belongs to the group, e.g. a GitHub App can only see the members of the
 * organization it’s installed on.
 */

/**
 * A Git provider adapter.
 * @typedef {object} GitProvider
 * @property {string} id Provider ID, e.g. `github`, which also names its sign-in method, its field
 * on users, and its routes, e.g. `/v1/auth/start/github`. A provider’s own routes live under
 * `/v1/setup/{id}` and `/v1/settings/{id}`, which only answer while it’s the site’s provider; see
 * {@link isProviderRouteAllowed}.
 * @property {string} label Name shown in messages, e.g. `GitHub`.
 * @property {Partial<Record<ProviderErrorCode, string>>} [errorCodes] Codes to answer with instead
 * of the provider-neutral ones, e.g. those GitHub’s adapter answered with before there were other
 * providers, which the CMS knows. See {@link getErrorCode}.
 * @property {(login: string) => boolean} isValidLogin Whether a string can be a username there.
 * @property {GroupRule} groupRule The sign-up rule for members of a group.
 * @property {(db: Database) => Promise<string | null>} getRepository The site’s repository, as
 * `owner/name`, once the service is connected to it; this needs no secrets.
 * @property {(db: Database) => Promise<boolean>} [canSignIn] Whether people can sign in with the
 * provider over the connection, e.g. only once a Gitea instance has an OAuth application; this
 * needs no secrets. Default: always.
 * @property {(db: Database) => Promise<Record<string, any>>} getSetupStatus What has been set up,
 * for the setup wizard, added to `GET /v1/setup/status`, e.g. the GitHub App and its installation.
 * @property {(db: Database, keys: DataKeys) => Promise<ProviderConnection | null>} connect Get the
 * connection, if it’s set up and its secrets can be decrypted.
 * @property {(token: string, context: RevokeContext) => Promise<boolean>} revokeToken Revoke a
 * token the service minted; `true` if it’s no longer usable, revoked now or already. GitHub’s
 * tokens revoke themselves, without the connection, e.g. while it’s being replaced; another
 * provider may need it.
 * @property {'minted' | 'stored'} [tokenModel] How the provider’s tokens come about: minted per
 * request, e.g. GitHub’s installation tokens or Gitea’s bot tokens, or `stored`, a token per role
 * the admin gives the service, e.g. GitLab’s project access tokens, which everyone with the role
 * shares. Those are rotated instead of revoked, as one person can’t be cut off on their own; see
 * `stored-tokens.js`. Default: `minted`.
 * @property {boolean} [tokensExpire] Whether the tokens the service mints expire on their own, as
 * GitHub’s do within an hour. Those that don’t, e.g. Gitea’s, are handed out until their
 * `expiresAt`, then revoked, as are those of a user losing access even after that. Default: `true`.
 * @property {(db: Database) => Promise<void>} forgetConnection Forget the connection, e.g. once its
 * secrets can no longer be decrypted after a re-key.
 * @property {(app: Hono<AppEnv>, platform: Platform) => void} registerRoutes Register the routes
 * that set up and manage the connection, e.g. a GitHub App’s.
 */

/**
 * Error returned by a provider’s API.
 */
export class ProviderError extends HttpError {
  /**
   * Create an error.
   * @param {string} code Error code the API answers with, e.g. `github_error`.
   * @param {number} providerStatus Status the provider responded with.
   * @param {string} message Message.
   */
  constructor(code, providerStatus, message) {
    super(502, code, message);
    this.name = 'ProviderError';
    this.providerStatus = providerStatus;
  }
}

/**
 * Get the error code to answer with: the provider-neutral one, unless the provider renames it.
 * @param {GitProvider} provider Provider.
 * @param {ProviderErrorCode} code Provider-neutral code.
 * @returns {string} Code.
 */
export const getErrorCode = (provider, code) => provider.errorCodes?.[code] ?? code;

/**
 * Get the error for something that needs the connection to the provider before it’s set up.
 * @param {GitProvider} provider Provider.
 * @returns {HttpError} Error.
 */
export const getProviderNotSetUpError = (provider) =>
  new HttpError(
    409,
    getErrorCode(provider, 'provider_not_set_up'),
    `The connection to ${provider.label} isn’t set up yet.`,
  );

/**
 * Check whether a provider’s minted tokens expire on their own.
 * @param {GitProvider} provider Provider.
 * @returns {boolean} Result.
 */
export const tokensExpire = (provider) => provider.tokensExpire ?? true;

/**
 * Setting that names the site’s provider.
 */
const GIT_PROVIDER_SETTING = 'git_provider';

/**
 * Make a provider the site’s, once its setup has begun to save a connection. The site uses one
 * provider; the previous one’s settings are left alone, as they’re harmless.
 * @param {Database} db Database.
 * @param {string} id Provider ID.
 * @returns {Promise<void>}
 */
export const setGitProvider = async (db, id) => {
  if ((await getSetting(db, GIT_PROVIDER_SETTING)) !== id) {
    await setSetting(db, GIT_PROVIDER_SETTING, id);
  }
};

/**
 * Get the site’s provider among those the deployment has.
 * @param {Database} db Database.
 * @param {GitProvider[]} providers Providers the deployment has, the default first.
 * @returns {Promise<GitProvider>} Provider.
 */
export const getGitProvider = async (db, providers) => {
  // Nothing to choose from, which spares every request a read
  if (providers.length === 1) {
    return providers[0];
  }

  /** @type {string | undefined} */
  const id = await getSetting(db, GIT_PROVIDER_SETTING);

  return providers.find((provider) => provider.id === id) ?? providers[0];
};

/**
 * Check whether a provider’s own routes may answer a request. Its settings only answer while it’s
 * the site’s provider. Its setup also answers while the site’s provider isn’t connected to a
 * repository, which is how an admin chooses another provider: its setup makes it the site’s. A
 * setup still on its way back from the provider when another connects the site is turned away, on
 * purpose, rather than take the site over; what the provider created then has to be deleted there.
 * @param {Database} db Database.
 * @param {GitProvider} provider Provider whose route was requested.
 * @param {GitProvider} siteProvider The site’s provider.
 * @param {'setup' | 'settings'} kind Kind of route.
 * @returns {Promise<boolean>} Result.
 */
export const isProviderRouteAllowed = async (db, provider, siteProvider, kind) =>
  provider.id === siteProvider.id ||
  (kind === 'setup' && (await siteProvider.getRepository(db)) === null);
