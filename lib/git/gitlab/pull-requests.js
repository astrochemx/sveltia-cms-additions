import { checkResponse, nullIfNotFound } from '../shared/http.js';

import { encodePath, fetchGitLab, GITLAB_RESPONSE, sendGitLabRequest } from './api.js';

/**
 * The merge requests of the site’s project on GitLab, for the scheduled publishing.
 * @import { PullRequestAccess, PullRequestInfo } from '../../core/git-provider.js';
 */

/**
 * Statuses GitLab refuses a merge with that aren’t errors: `405 Method Not Allowed` when the merge
 * request can’t be merged now, e.g. while its pipeline runs, `406 Not Acceptable` for a conflict,
 * `409 Conflict` when its branch no longer points at the commit given, and `422 Unprocessable
 * Entity` for a merge request GitLab is still checking.
 * @see https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request
 */
const REFUSED_STATUSES = [405, 406, 409, 422];

/**
 * States of a merge request, by GitLab’s names, any other counting as closed. One is `locked` while
 * GitLab merges it, which hasn’t succeeded yet, so it counts as open and is looked at again.
 * @type {Record<string, PullRequestInfo['state']>}
 */
const STATES = { opened: 'open', locked: 'open', merged: 'merged' };

/**
 * Create the access to the merge requests of a project.
 * @param {object} args Arguments.
 * @param {string} args.url URL of the instance.
 * @param {number} args.projectId GitLab’s ID of the project.
 * @param {string} args.token Token with the editor’s access.
 * @returns {PullRequestAccess} Access.
 */
export const createPullRequestAccess = ({ url, projectId, token }) => {
  const root = `/projects/${projectId}`;

  return {
    /**
     * Read a merge request.
     * @param {number} number Its IID.
     * @returns {Promise<PullRequestInfo | null>} Merge request.
     * @see https://docs.gitlab.com/api/merge_requests/#get-single-mr
     */
    get: async (number) => {
      /** @type {any} */
      const request = await nullIfNotFound(
        fetchGitLab(url, `${root}/merge_requests/${number}`, { token }),
      );

      if (!request) {
        return null;
      }

      return {
        state: STATES[request.state] ?? 'closed',
        headSha: request.sha,
        headBranch: request.source_branch,
        baseBranch: request.target_branch,
        fromRepository: request.source_project_id === request.target_project_id,
        mergeSha: request.merge_commit_sha ?? request.squash_commit_sha ?? null,
      };
    },
    /**
     * Merge a merge request, pinned to a commit.
     * @param {number} number Its IID.
     * @param {{ sha: string, method: 'merge' | 'squash', title: string }} options Options.
     * @returns {Promise<boolean>} Whether it’s merged.
     * @see https://docs.gitlab.com/api/merge_requests/#merge-a-merge-request
     */
    merge: async (number, { sha, method, title }) => {
      const response = await sendGitLabRequest(
        url,
        `/api/v4${root}/merge_requests/${number}/merge`,
        {
          method: 'PUT',
          token,
          body: {
            sha,
            squash: method === 'squash',
            [method === 'squash' ? 'squash_commit_message' : 'merge_commit_message']: title,
          },
        },
      );

      if (REFUSED_STATUSES.includes(response.status)) {
        return false;
      }

      await checkResponse(response, GITLAB_RESPONSE);

      return true;
    },
    /**
     * Delete a branch.
     * @param {string} branch Branch.
     * @returns {Promise<void>}
     * @see https://docs.gitlab.com/api/branches/#delete-repository-branch
     */
    deleteBranch: async (branch) => {
      const response = await sendGitLabRequest(
        url,
        `/api/v4${root}/repository/branches/${encodePath(branch)}`,
        { method: 'DELETE', token },
      );

      // Already gone, e.g. removed by GitLab on merge, as a merge request can ask
      if (response.status === 404) {
        return;
      }

      await checkResponse(response, GITLAB_RESPONSE);
    },
  };
};
