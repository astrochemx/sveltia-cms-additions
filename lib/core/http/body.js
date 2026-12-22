import { HttpError } from './errors.js';

/**
 * @import { Context } from 'hono';
 * @import { AppEnv } from '../../types.js';
 */

/**
 * Largest request body read by default, far above what a request normally holds. Routes that take
 * more, e.g. lists, pass a limit of their own.
 */
export const MAX_BODY_BYTES = 64 * 1024;

/**
 * Get the error for a body over the limit.
 * @returns {HttpError} Error.
 */
const getTooLargeError = () =>
  new HttpError(413, 'body_too_large', 'The request body is too large.');

/**
 * Read a request body, giving up as soon as it goes over the limit, whatever `Content-Length` says.
 * @param {Request} request Request.
 * @param {number} maxBytes Limit.
 * @returns {Promise<ArrayBuffer>} Body.
 * @throws {HttpError} If it’s too large.
 */
const readLimited = async (request, maxBytes) => {
  if (Number(request.headers.get('content-length')) > maxBytes) {
    throw getTooLargeError();
  }

  /** @type {Uint8Array[]} */
  const chunks = [];
  let size = 0;

  if (request.body) {
    // Leaving the loop early cancels the stream
    // eslint-disable-next-line no-restricted-syntax
    for await (const chunk of request.body) {
      size += chunk.byteLength;

      if (size > maxBytes) {
        throw getTooLargeError();
      }

      chunks.push(chunk);
    }
  }

  return new Blob(chunks).arrayBuffer();
};

/**
 * Read the JSON body of a request. It can be read more than once, e.g. by a middleware and then the
 * handler.
 * @param {Context<AppEnv>} c Hono context.
 * @param {object} [options] Options.
 * @param {number} [options.maxBytes] Largest body accepted.
 * @returns {Promise<Record<string, any>>} Parsed body.
 * @throws {HttpError} If the body is too large or isn’t a JSON object.
 */
export const readJson = async (c, { maxBytes = MAX_BODY_BYTES } = {}) => {
  /** @type {unknown} */
  let body;

  try {
    const { bodyCache } = c.req;

    // Kept where Hono caches the body, so it can be read again
    bodyCache.arrayBuffer ??= Promise.resolve(await readLimited(c.req.raw, maxBytes));
    body = await c.req.json();
  } catch (error) {
    if (error instanceof HttpError) {
      throw error;
    }

    body = undefined;
  }

  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'invalid_body', 'The request body must be a JSON object.');
  }

  return /** @type {Record<string, any>} */ (body);
};
