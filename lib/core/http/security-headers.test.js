// cSpell:ignore nosniff HSTS
import { Hono } from 'hono';
import { beforeEach, describe, expect, test } from 'vitest';

import { request, resetState } from '../../test/helpers.js';

import { addSecurityHeaders, securityHeaders } from './security-headers.js';

const ORIGIN = 'https://cms.example';

/**
 * Check the headers every response over HTTPS has.
 * @param {Response} response Response.
 */
const expectSecurityHeaders = (response) => {
  expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('strict-transport-security')).toBe('max-age=31536000');
};

beforeEach(async () => {
  await resetState();
});

describe('the app’s responses', () => {
  test('have the headers on a JSON response, keeping the CORS ones', async () => {
    const response = await request('/version', { headers: { Origin: ORIGIN } });

    expect(response.status).toBe(200);
    expectSecurityHeaders(response);
    expect(response.headers.get('access-control-allow-origin')).toBe(ORIGIN);
    expect(response.headers.get('vary')).toBe('Origin');
    expect(response.headers.get('content-security-policy')).toBeNull();
  });

  test('have the headers on an error response', async () => {
    const response = await request('/nothing');

    expect(response.status).toBe(404);
    expectSecurityHeaders(response);
  });

  test('have the headers on a refused origin and a preflight', async () => {
    const refused = await request('/v1/users', { headers: { Origin: ORIGIN } });

    expect(refused.status).toBe(403);
    expectSecurityHeaders(refused);
    expect(refused.headers.get('access-control-allow-origin')).toBeNull();

    const preflight = await request('/version', {
      method: 'OPTIONS',
      headers: { Origin: ORIGIN },
    });

    expect(preflight.status).toBe(204);
    expectSecurityHeaders(preflight);
    expect(preflight.headers.get('access-control-max-age')).toBe('600');
  });

  test('keep the HTML page from loading anything or being framed', async () => {
    const response = await request('/');

    expect(response.headers.get('content-type')).toContain('text/html');
    expectSecurityHeaders(response);
    expect(response.headers.get('content-security-policy')).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
    expect(response.headers.get('x-frame-options')).toBe('DENY');
  });
});

describe('securityHeaders()', () => {
  const app = new Hono();

  app.use(securityHeaders());
  app.get('/plain', (c) => c.text('ok'));
  app.get('/cached', (c) => c.text('ok', 200, { 'Cache-Control': 'max-age=60' }));
  // Its headers are immutable
  app.get('/redirect', () => Response.redirect('https://git.example/', 302));

  test('leaves HSTS out over plain HTTP', async () => {
    const response = await app.request('http://localhost:8787/plain');

    expect(response.headers.get('strict-transport-security')).toBeNull();
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
  });

  test('keeps a handler’s own Cache-Control', async () => {
    const response = await app.request('https://additions.example/cached');

    expect(response.headers.get('cache-control')).toBe('max-age=60');
  });

  test('adds to a response with immutable headers', async () => {
    const response = await app.request('https://additions.example/redirect');

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://git.example/');
    expectSecurityHeaders(response);
  });
});

describe('addSecurityHeaders()', () => {
  test('copies a response with immutable headers', () => {
    const response = addSecurityHeaders(
      new Request('https://additions.example/'),
      Response.redirect('https://git.example/', 302),
    );

    expect(response.status).toBe(302);
    expectSecurityHeaders(response);
  });

  test('returns a WebSocket upgrade as it is', () => {
    // Only the Workers runtime can make a real one
    const upgrade = /** @type {Response} */ (/** @type {unknown} */ ({ status: 101 }));

    expect(addSecurityHeaders(new Request('https://additions.example/'), upgrade)).toBe(upgrade);
  });
});
