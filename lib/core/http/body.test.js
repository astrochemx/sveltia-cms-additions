import { Hono } from 'hono';
import { describe, expect, test } from 'vitest';

import { MAX_BODY_BYTES, readJson } from './body.js';
import { useJsonErrors } from './errors.js';

const app = new Hono();

useJsonErrors(app);
app.use('/twice', async (c, next) => {
  await readJson(c);
  await next();
});
app.post('/', async (c) => c.json(await readJson(c)));
app.post('/twice', async (c) => c.json(await readJson(c)));
app.post('/large', async (c) => c.json(await readJson(c, { maxBytes: MAX_BODY_BYTES * 2 })));

/**
 * Send a body.
 * @param {string} path Path.
 * @param {any} body Body.
 * @param {Record<string, string>} [headers] Headers.
 * @returns {Promise<{ status: number, body: any }>} Status and parsed response.
 */
const send = async (path, body, headers = {}) => {
  const response = await app.request(
    path,
    /** @type {RequestInit} */ ({ method: 'POST', body, headers, duplex: 'half' }),
  );

  return { status: response.status, body: await response.json() };
};

/**
 * Get a JSON body of a given size.
 * @param {number} bytes Size.
 * @returns {string} Body.
 */
const jsonOfSize = (bytes) => JSON.stringify({ a: 'x'.repeat(bytes - 8) });
const tooLarge = { status: 413, body: { error: { code: 'body_too_large' } } };

describe('readJson', () => {
  test('parses a body up to the limit, and reads it again', async () => {
    const body = jsonOfSize(MAX_BODY_BYTES);

    await expect(send('/', body)).resolves.toMatchObject({ status: 200 });
    await expect(send('/twice', '{"a":"é"}')).resolves.toEqual({ status: 200, body: { a: 'é' } });
  });

  test('refuses a body over the limit', async () => {
    await expect(send('/', jsonOfSize(MAX_BODY_BYTES + 1))).resolves.toMatchObject(tooLarge);
  });

  test('refuses a large Content-Length without reading the body', async () => {
    await expect(
      send('/', '{}', { 'Content-Length': String(MAX_BODY_BYTES + 1) }),
    ).resolves.toMatchObject(tooLarge);
  });

  test('counts while reading, whatever Content-Length says', async () => {
    const stream = new ReadableStream({
      /**
       * Send chunks without ever ending.
       * @param {ReadableStreamDefaultController} controller Controller.
       * @returns {void}
       */
      pull: (controller) => controller.enqueue(new Uint8Array(1024)),
    });

    await expect(send('/', stream, { 'Content-Length': '2' })).resolves.toMatchObject(tooLarge);
  });

  test('takes a limit of its own for a route', async () => {
    await expect(send('/large', jsonOfSize(MAX_BODY_BYTES + 1))).resolves.toMatchObject({
      status: 200,
    });
  });

  test('refuses an empty or malformed body', async () => {
    const invalid = { status: 400, body: { error: { code: 'invalid_body' } } };

    await expect(send('/', undefined)).resolves.toMatchObject(invalid);
    await expect(send('/', 'not JSON')).resolves.toMatchObject(invalid);
  });
});
