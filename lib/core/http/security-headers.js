/**
 * Security headers every response carries. Most responses hold session or Git tokens, so they must
 * not be cached, sniffed or leaked in a referrer.
 * @import { MiddlewareHandler } from 'hono';
 * @import { AppEnv } from '../../types.js';
 */

// cSpell:ignore nosniff

/**
 * Headers of the service’s HTML page, which loads nothing and can’t be framed.
 * @type {Record<string, string>}
 */
export const HTML_PAGE_HEADERS = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Frame-Options': 'DENY',
};

/**
 * Get the security headers to add to a response.
 * @param {string} url URL of the request.
 * @param {Headers} headers Headers of the response, whose own `Cache-Control` is kept.
 * @returns {[string, string][]} Names and values.
 */
const getSecurityHeaders = (url, headers) => {
  /** @type {[string, string][]} */
  const added = [
    ['X-Content-Type-Options', 'nosniff'],
    ['Referrer-Policy', 'no-referrer'],
  ];

  if (!headers.has('Cache-Control')) {
    added.push(['Cache-Control', 'no-store']);
  }

  // Browsers ignore it over plain HTTP, which is only used in local development
  if (new URL(url).protocol === 'https:') {
    added.push(['Strict-Transport-Security', 'max-age=31536000']);
  }

  return added;
};

/**
 * Add the security headers to a response made outside the app’s middleware.
 * @param {Request} request Request it answers.
 * @param {Response} response Response, whose headers may be immutable, e.g. one from a Durable
 * Object.
 * @returns {Response} A copy with the headers, or the response itself for a WebSocket upgrade,
 * which can’t be copied.
 */
export const addSecurityHeaders = (request, response) => {
  if (response.status === 101) {
    return response;
  }

  const copy = new Response(response.body, response);

  getSecurityHeaders(request.url, copy.headers).forEach(([name, value]) => {
    copy.headers.set(name, value);
  });

  return copy;
};

/**
 * Middleware that adds the security headers to every response of an app, including errors. It has
 * to be registered before any middleware that can answer a request.
 * @returns {MiddlewareHandler<AppEnv>} Middleware.
 */
export const securityHeaders = () => async (c, next) => {
  await next();

  // A WebSocket upgrade’s response can’t be changed
  if (c.res.status !== 101) {
    // `c.header()` copies a response first, so immutable headers don’t matter
    getSecurityHeaders(c.req.url, c.res.headers).forEach(([name, value]) => {
      c.header(name, value);
    });
  }
};
