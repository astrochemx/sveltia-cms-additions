import { encodeSegments, nullIfNotFound } from '../shared/http.js';
import { getPullRequestState } from '../shared/pull-requests.js';

import { fetchGitHub, readGitHubResponse, sendGitHubRequest } from './api.js';

/**
 * The pull requests of the site’s repository on GitHub, for the scheduled publishing.
 * @import { PullRequestAccess, PullRequestInfo } from '../../core/git-provider.js';
 */

/**
 * Permissions of the token a task gets.
 * @type {Record<string, string>}
 */
export const PULL_REQUEST_PERMISSIONS = {
  contents: 'write',
  metadata: 'read',
  pull_requests: 'write',
};

/**
 * Statuses GitHub refuses a merge with that aren’t errors: `405 Method Not Allowed` whenever the
 * pull request can’t be merged, whatever the reason, and `409 Conflict` when its branch no longer
 * points at the commit given.
 */
const REFUSED_STATUSES = [405, 409];

/**
 * Create the access to the pull requests of a repository.
 * @param {string} repository Repository, as `owner/name`.
 * @param {string} token Installation token with {@link PULL_REQUEST_PERMISSIONS}.
 * @returns {PullRequestAccess} Access.
 */
export const createPullRequestAccess = (repository, token) => {
  const auth = `Bearer ${token}`;
  const root = `/repos/${repository}`;

  return {
    /**
     * Read a pull request.
     * @param {number} number Number.
     * @returns {Promise<PullRequestInfo | null>} Pull request.
     * @see https://docs.github.com/en/rest/pulls/pulls#get-a-pull-request
     */
    get: async (number) => {
      /** @type {any} */
      const pull = await nullIfNotFound(fetchGitHub(`${root}/pulls/${number}`, { auth }));

      if (!pull) {
        return null;
      }

      return {
        state: getPullRequestState(pull),
        headSha: pull.head.sha,
        headBranch: pull.head.ref,
        baseBranch: pull.base.ref,
        fromRepository:
          String(pull.head.repo?.full_name ?? '').toLowerCase() === repository.toLowerCase(),
        mergeSha: pull.merged ? (pull.merge_commit_sha ?? null) : null,
      };
    },
    /**
     * Merge a pull request, pinned to a commit.
     * @param {number} number Number.
     * @param {{ sha: string, method: 'merge' | 'squash', title: string }} options Options.
     * @returns {Promise<boolean>} Whether it’s merged.
     * @see https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request
     */
    merge: async (number, { sha, method, title }) => {
      const response = await sendGitHubRequest(`${root}/pulls/${number}/merge`, {
        method: 'PUT',
        auth,
        body: { merge_method: method, commit_title: title, sha },
      });

      if (REFUSED_STATUSES.includes(response.status)) {
        return false;
      }

      // Anything else that went wrong is thrown, with GitHub’s message
      await readGitHubResponse(response, { authenticated: true });

      return true;
    },
    /**
     * Delete a branch.
     * @param {string} branch Branch.
     * @returns {Promise<void>}
     * @see https://docs.github.com/en/rest/git/refs#delete-a-reference
     */
    deleteBranch: async (branch) => {
      const response = await sendGitHubRequest(`${root}/git/refs/heads/${encodeSegments(branch)}`, {
        method: 'DELETE',
        auth,
      });

      // Already gone, e.g. deleted by GitHub on merge, which a repository can be set to do
      if (response.status === 404 || response.status === 422) {
        return;
      }

      await readGitHubResponse(response, { authenticated: true });
    },
  };
};
