import { createProviderErrorClass, readJsonResponse, sendRequest } from '../shared/http.js';

/**
 * Error returned by GitLab.
 */
export const GitLabError = createProviderErrorClass('GitLabError');

/**
 * How to read GitLab’s responses: the error to throw for one that isn’t a success, and the
 * name it goes by in its message.
 */
export const GITLAB_RESPONSE = { ErrorClass: GitLabError, label: 'GitLab' };

/**
 * Send a request to a GitLab instance.
 * @param {string} url URL of the instance, e.g. `https://gitlab.com`, without a trailing slash.
 * @param {string} path Path under the instance, e.g. `/api/v4/user`.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {string} [options.token] Access token, sent in the `PRIVATE-TOKEN` header.
 * @param {string} [options.bearer] OAuth access token, sent in the `Authorization` header.
 * @param {any} [options.body] JSON body.
 * @param {Record<string, string>} [options.form] Form body, e.g. for the OAuth token endpoint.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendGitLabRequest = (url, path, { method = 'GET', token, bearer, body, form } = {}) =>
  sendRequest(`${url}${path}`, {
    method,
    redirect: 'manual',
    headers: {
      ...(token ? { 'PRIVATE-TOKEN': token } : {}),
      ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
    },
    body,
    form,
  });

/**
 * Send a request to an instance’s REST API and return the JSON response.
 * @template T
 * @param {string} url URL of the instance.
 * @param {string} path Path under the API, e.g. `/user`.
 * @param {object} [options] Options for {@link sendGitLabRequest}.
 * @param {string} [options.method] Method.
 * @param {string} [options.token] Access token.
 * @param {string} [options.bearer] OAuth access token.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {GitLabError} If GitLab responds with an error.
 */
export const fetchGitLab = async (url, path, options) =>
  readJsonResponse(await sendGitLabRequest(url, `/api/v4${path}`, options), GITLAB_RESPONSE);

/**
 * Encode a project or group path for the API, where its slashes are encoded too.
 * @param {string} path Path.
 * @returns {string} Encoded path.
 */
export const encodePath = (path) => encodeURIComponent(path);
