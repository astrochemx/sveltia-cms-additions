import { createProviderErrorClass, readJsonResponse, sendRequest } from '../shared/http.js';

/**
 * Error returned by a Gitea or Forgejo instance.
 */
export const GiteaError = createProviderErrorClass('GiteaError');

/**
 * How to read an instance’s responses: the error to throw for one that isn’t a success, and the
 * name it goes by in its message.
 */
export const GITEA_RESPONSE = { ErrorClass: GiteaError, label: 'The Git host' };

/**
 * Send a request to an instance.
 * @param {string} url URL of the instance, e.g. `https://codeberg.org`, without a trailing slash.
 * @param {string} path Path under the instance, e.g. `/api/v1/version`.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {string} [options.auth] `Authorization` header value.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendGiteaRequest = (url, path, { method = 'GET', auth, body } = {}) =>
  sendRequest(`${url}${path}`, {
    method,
    // A request that’s refused is answered, not sent on to a page that asks to sign in
    redirect: 'manual',
    headers: auth ? { Authorization: auth } : {},
    body,
  });

/**
 * Send a request to an instance’s API and return the JSON response.
 * @template T
 * @param {string} url URL of the instance.
 * @param {string} path Path under the API, e.g. `/user`.
 * @param {object} [options] Options for {@link sendGiteaRequest}.
 * @param {string} [options.method] Method.
 * @param {string} [options.auth] `Authorization` header value.
 * @param {any} [options.body] JSON body.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {GiteaError} If the instance responds with an error.
 */
export const fetchGitea = async (url, path, options) =>
  readJsonResponse(await sendGiteaRequest(url, `/api/v1${path}`, options), GITEA_RESPONSE);
