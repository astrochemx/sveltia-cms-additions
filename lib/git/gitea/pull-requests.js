import { checkResponse, encodeSegments, nullIfNotFound } from '../shared/http.js';
import { getPullRequestState } from '../shared/pull-requests.js';

import { fetchGitea, GITEA_RESPONSE, sendGiteaRequest } from './api.js';

/**
 * The pull requests of the site’s repository on Gitea or Forgejo, for the scheduled publishing.
 * @import { PullRequestAccess, PullRequestInfo } from '../../core/git-provider.js';
 */

/**
 * Statuses the instance refuses a merge with that aren’t errors: `405 Method Not Allowed` whenever
 * the pull request can’t be merged, and `409 Conflict` when its branch no longer points at the
 * commit given.
 */
const REFUSED_STATUSES = [405, 409];

/**
 * First Gitea release that refuses a merge pinned to a commit the branch no longer points at, with
 * `head_commit_id`. Every Forgejo release does, as Forgejo forked from Gitea 1.18.
 * @see https://github.com/go-gitea/gitea/pull/18032
 */
const PINNED_MERGE_VERSION = [1, 16];

/**
 * Check whether an instance’s version refuses a merge pinned to a commit the branch no longer
 * points at. Gitea numbers its releases `1.x` up to 1.27 and `28.0` on, while Forgejo numbers
 * them `1.18`–`1.21`, then `7.0` on, with a `+gitea-1.22.0` suffix. A version that can’t be read,
 * e.g. a custom build’s, is taken to.
 * @param {string} version Version, as `/api/v1/version` gives it, e.g. `1.22.3` or
 * `17.0.4+gitea-1.22.0`.
 * @returns {boolean} Result.
 */
export const isPinnedMergeVersion = (version) => {
  const match = /^v?(\d+)\.(\d+)/.exec(version);

  if (!match) {
    return true;
  }

  const [major, minor] = [Number(match[1]), Number(match[2])];
  const [minMajor, minMinor] = PINNED_MERGE_VERSION;

  return major > minMajor || (major === minMajor && minor >= minMinor);
};

/**
 * Create the access to the pull requests of a repository.
 * @param {object} args Arguments.
 * @param {string} args.url URL of the instance.
 * @param {string} args.repository Repository, as `owner/name`.
 * @param {string} args.auth The editor bot’s `Authorization` header value.
 * @returns {PullRequestAccess} Access.
 */
export const createPullRequestAccess = ({ url, repository, auth }) => {
  const [owner, name] = repository.split('/');
  const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;

  return {
    /**
     * Read a pull request.
     * @param {number} number Number.
     * @returns {Promise<PullRequestInfo | null>} Pull request.
     */
    get: async (number) => {
      /** @type {any} */
      const pull = await nullIfNotFound(fetchGitea(url, `${root}/pulls/${number}`, { auth }));

      if (!pull) {
        return null;
      }

      return {
        state: getPullRequestState(pull),
        headSha: pull.head.sha,
        headBranch: pull.head.ref,
        baseBranch: pull.base.ref,
        // A fork’s branch has another repository, or `-1` once the fork is deleted
        fromRepository:
          typeof pull.head.repo_id === 'number' &&
          pull.head.repo_id !== -1 &&
          pull.head.repo_id === pull.base.repo_id,
        mergeSha: pull.merged ? (pull.merge_commit_sha ?? null) : null,
      };
    },
    /**
     * Merge a pull request, pinned to a commit.
     * @param {number} number Number.
     * @param {{ sha: string, method: 'merge' | 'squash', title: string }} options Options.
     * @returns {Promise<boolean>} Whether it’s merged.
     */
    merge: async (number, { sha, method, title }) => {
      const response = await sendGiteaRequest(url, `/api/v1${root}/pulls/${number}/merge`, {
        method: 'POST',
        auth,
        body: { Do: method, MergeTitleField: title, head_commit_id: sha },
      });

      if (REFUSED_STATUSES.includes(response.status)) {
        return false;
      }

      await checkResponse(response, GITEA_RESPONSE);

      return true;
    },
    /**
     * Check that the instance refuses a merge pinned to a commit the branch no longer points at.
     * Asked with the bot’s credentials, as an instance may only answer people who are signed in.
     * @returns {Promise<string | null>} `null` if it does, or what’s needed.
     */
    checkPinnedMerge: async () => {
      /** @type {{ version?: string }} */
      const { version = '' } = await fetchGitea(url, '/version', { auth });

      return isPinnedMergeVersion(version)
        ? null
        : `Scheduled publishing needs Gitea 1.16 or later, or Forgejo; this instance runs ${version}.`;
    },
    /**
     * Delete a branch.
     * @param {string} branch Branch.
     * @returns {Promise<void>}
     */
    deleteBranch: async (branch) => {
      const response = await sendGiteaRequest(
        url,
        `/api/v1${root}/branches/${encodeSegments(branch)}`,
        { method: 'DELETE', auth },
      );

      if (response.status === 404) {
        return;
      }

      await checkResponse(response, GITEA_RESPONSE);
    },
  };
};
