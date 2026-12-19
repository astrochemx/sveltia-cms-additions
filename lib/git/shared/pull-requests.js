/**
 * What the pull requests of GitHub and of Gitea, whose API follows GitHub’s, have in common.
 * @import { PullRequestInfo } from '../../core/git-provider.js';
 */

/**
 * Get the state of a pull request.
 * @param {{ merged: boolean, state: string }} pull Pull request.
 * @returns {PullRequestInfo['state']} State.
 */
export const getPullRequestState = ({ merged, state }) => {
  if (merged) {
    return 'merged';
  }

  return state === 'open' ? 'open' : 'closed';
};
