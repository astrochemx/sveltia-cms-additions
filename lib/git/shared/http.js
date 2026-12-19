import { toUtf8 } from '../../core/crypto/encoding.js';
import { ProviderError } from '../../core/git-provider.js';

/**
 * What the providers’ API clients share: how a request is sent, and how an error response is read.
 */

/**
 * How long a request to a provider may take before it’s given up, so a stalled request doesn’t
 * hold up a tenant’s Durable Object, which handles all of the tenant’s requests.
 */
const REQUEST_TIMEOUT = 15 * 1000;

/**
 * Send a request to a provider, as this service: JSON is accepted unless other headers say so, and
 * a JSON or form body comes with its `Content-Type`.
 * @param {string | URL} url URL.
 * @param {object} [options] Options.
 * @param {string} [options.method] Method.
 * @param {RequestRedirect} [options.redirect] How a redirect is handled. Default: followed.
 * @param {Record<string, string>} [options.headers] Headers of the provider, e.g. `Authorization`.
 * @param {any} [options.body] JSON body.
 * @param {Record<string, string>} [options.form] Form body, e.g. for an OAuth token endpoint.
 * @returns {Promise<Response>} Response, whatever its status.
 */
export const sendRequest = (url, { method = 'GET', redirect, headers = {}, body, form } = {}) =>
  fetch(url, {
    method,
    ...(redirect ? { redirect } : {}),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    headers: {
      Accept: 'application/json',
      'User-Agent': 'sveltia-cms-additions',
      ...headers,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...(form ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
    },
    body: body ? JSON.stringify(body) : form && new URLSearchParams(form).toString(),
  });

/**
 * Get the `Authorization` header value of a username and password, or a client ID and secret.
 * @param {string} login Username.
 * @param {string} password Password.
 * @returns {string} Header value.
 */
export const toBasicAuth = (login, password) =>
  `Basic ${toUtf8(`${login}:${password}`).toBase64()}`;

/**
 * Read the message of an error response, which the providers send as `message`, or `error` for an
 * OAuth endpoint.
 * @param {Response} response Response.
 * @returns {Promise<string | undefined>} Message, if there’s one.
 */
export const readErrorMessage = async (response) => {
  /** @type {any} */
  let details;

  try {
    details = await response.json();
  } catch {
    return undefined;
  }

  const message = details?.message ?? details?.error;

  return typeof message === 'string' && message ? message : undefined;
};

/**
 * Describe an error response.
 * @param {string} label Name of the provider, e.g. `GitHub`.
 * @param {number} status Status.
 * @param {string | undefined} message Message the provider sent, if any.
 * @returns {string} Description, e.g. `GitHub responded with 404: Not Found.`.
 */
export const describeErrorResponse = (label, status, message) =>
  `${label} responded with ${status}${message ? `: ${message}` : ''}.`;

/**
 * Create the class of the errors a provider’s API returns.
 * @template {Record<string, any>} [Fields={}]
 * @param {string} name Name of the class, e.g. `GitLabError`.
 * @param {object} [options] Options.
 * @param {string} [options.code] Error code the API answers with. Default: the provider-neutral
 * `provider_error`.
 * @param {Fields} [options.fields] Further fields of the errors, with their default values, e.g.
 * `{ rateLimited: false }`.
 * @returns {new (status: number, message: string, fields?: Partial<Fields>) =>
 * ProviderError & Fields} Class, whose constructor takes the status the provider responded with, a
 * message, and any further fields.
 */
export const createProviderErrorClass = (
  name,
  { code = 'provider_error', fields = /** @type {Fields} */ ({}) } = {},
) =>
  /**
   * Error returned by the provider.
   */
  class extends ProviderError {
    /**
     * Create an error.
     * @param {number} status Status the provider responded with.
     * @param {string} message Message.
     * @param {Partial<Fields>} [values] Further fields, over their default values.
     */
    constructor(status, message, values = {}) {
      super(code, status, message);
      this.name = name;
      Object.assign(this, fields, values);
    }
  };

/**
 * Read a JSON response of a provider’s API.
 * @template T
 * @param {Response} response Response.
 * @param {object} args Arguments.
 * @param {new (status: number, message: string) => ProviderError} args.ErrorClass Class of the
 * error thrown for an error response.
 * @param {string} args.label Name of the provider, for the error message, e.g. `GitLab`.
 * @param {(response: Response, message: string | undefined) => ProviderError | null} [args.getError]
 * Function that gets the error to throw for an error response instead of the usual one, e.g. for a
 * rate limit, or `null` to throw the usual one.
 * @returns {Promise<T>} Parsed response, or `null` for an empty one.
 * @throws {ProviderError} If the provider responded with an error.
 */
export const readJsonResponse = async (response, { ErrorClass, label, getError }) => {
  if (!response.ok) {
    const message = await readErrorMessage(response);

    throw (
      getError?.(response, message) ??
      new ErrorClass(response.status, describeErrorResponse(label, response.status, message))
    );
  }

  return response.status === 204 ? /** @type {T} */ (null) : response.json();
};

/**
 * Throw the error of a response that isn’t a success, leaving the body of one that is.
 * @param {Response} response Response.
 * @param {Parameters<typeof readJsonResponse>[1]} args Arguments for {@link readJsonResponse}.
 * @returns {Promise<void>}
 * @throws {ProviderError} If the provider responded with an error.
 */
export const checkResponse = async (response, args) => {
  if (!response.ok) {
    await readJsonResponse(response, args);
  }
};

/**
 * Wait for a request for something that may not exist.
 * @template T
 * @param {Promise<T>} request Request.
 * @returns {Promise<T | null>} Response, or `null` if the provider answered with a 404.
 * @throws {ProviderError} If the provider responded with another error.
 */
export const nullIfNotFound = async (request) => {
  try {
    return await request;
  } catch (error) {
    if (error instanceof ProviderError && error.providerStatus === 404) {
      return null;
    }

    throw error;
  }
};

/**
 * Encode a path for a URL, keeping its slashes, e.g. a branch name, which GitHub and Gitea take
 * with slashes as they are.
 * @param {string} path Path.
 * @returns {string} Encoded path.
 */
export const encodeSegments = (path) => path.split('/').map(encodeURIComponent).join('/');
