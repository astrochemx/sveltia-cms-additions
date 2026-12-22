/**
 * Error that becomes a JSON error response: `{ error: { code, message } }`. The CMS maps `code` to
 * a localized string, so codes are stable while messages are for developers.
 */
export class HttpError extends Error {
  /**
   * Create an error.
   * @param {number} status HTTP status.
   * @param {string} code Stable, machine-readable error code.
   * @param {string} message Developer-facing message.
   * @param {Record<string, string>} [headers] Extra response headers, e.g. `Retry-After`.
   */
  constructor(status, code, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

/**
 * Get the error for a request that changes nothing, e.g. a body without any of the fields that can
 * be changed.
 * @returns {HttpError} Error.
 */
export const getNothingToChangeError = () =>
  new HttpError(400, 'invalid_body', 'Nothing to change.');

/**
 * Get the error for a path that isn’t served, e.g. a provider’s routes on a site using another.
 * @returns {HttpError} Error.
 */
export const getNotFoundError = () => new HttpError(404, 'not_found', 'There is nothing here.');

/**
 * Create a JSON error response.
 * @param {number} status HTTP status.
 * @param {string} code Error code.
 * @param {string} message Error message.
 * @param {Record<string, string>} [headers] Extra response headers.
 * @returns {Response} Response.
 */
export const errorResponse = (status, code, message, headers = {}) =>
  Response.json({ error: { code, message } }, { status, headers });

/**
 * Make an app answer every error, and a path it doesn’t know, with a JSON error response. An
 * {@link HttpError} gives its own status and code, and a write refused because the data key was
 * rotated meanwhile is reported as one to try again; anything else is logged and reported as an
 * internal error, without the details.
 * @param {import('hono').Hono<any>} app App.
 */
export const useJsonErrors = (app) => {
  app.onError((error) => {
    if (error instanceof HttpError) {
      return errorResponse(error.status, error.code, error.message, error.headers);
    }

    // Raised by the database triggers for a value encrypted with a data key read just before it
    // was replaced
    if (String(error?.message).includes('data_key_stale')) {
      return errorResponse(409, 'data_key_changed', 'The data key has just changed. Try again.');
    }

    // eslint-disable-next-line no-console
    console.error(error);

    return errorResponse(500, 'internal_error', 'Something went wrong.');
  });

  app.notFound(() => {
    const { status, code, message } = getNotFoundError();

    return errorResponse(status, code, message);
  });
};
