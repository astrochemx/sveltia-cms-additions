import { describe, expect, test } from 'vitest';

import { ProviderError } from '../../core/git-provider.js';
import { HttpError } from '../../core/http/errors.js';

import {
  getConnectionStatus,
  normalizeInstanceUrl,
  readOAuthApplication,
  readRepositoryPath,
  withOAuthApplication,
} from './connection.js';

describe('normalizeInstanceUrl()', () => {
  test('keeps an HTTPS URL without its query, hash or trailing slash', () => {
    expect(normalizeInstanceUrl('https://git.example/sub/?a=1#b', { label: 'Gitea' })).toBe(
      'https://git.example/sub',
    );
  });

  test('uses the default URL when none is given, if there is one', () => {
    const options = { label: 'GitLab', defaultUrl: 'https://gitlab.com' };

    expect(normalizeInstanceUrl(undefined, options)).toBe('https://gitlab.com');
    expect(normalizeInstanceUrl('', options)).toBe('https://gitlab.com');
    expect(() => normalizeInstanceUrl(undefined, { label: 'Gitea' })).toThrow(
      'The URL of Gitea must start with `https://`.',
    );
  });

  test('refuses other protocols and credentials', () => {
    ['http://git.example', 'https://me:pass@git.example', 'not a URL', 42].forEach((value) => {
      expect(() => normalizeInstanceUrl(value, { label: 'GitLab' })).toThrow('https://');
    });
  });

  test('accepts public domain names, and localhost', () => {
    [
      'https://gitlab.example.com',
      'https://localhost:3000',
      'https://LOCALHOST',
      'https://gitea.test',
      'https://local.example.com',
      'https://internal.example',
      'https://mylocal',
      'https://1.example.com',
    ].forEach((value) => {
      expect(normalizeInstanceUrl(value, { label: 'GitLab' })).toBe(value.toLowerCase());
    });
  });

  test('refuses IP addresses and local network names', () => {
    [
      'https://127.0.0.1',
      'https://10.0.0.5:8443/git',
      'https://169.254.169.254',
      'https://2130706433',
      'https://0x7f.1',
      'https://127.1.',
      'https://[::1]',
      'https://[fd00::1]:3000',
      'https://[::ffff:127.0.0.1]',
      'https://foo.localhost',
      'https://localhost.',
      'https://printer.local',
      'https://foo.internal',
      'https://FOO.INTERNAL.',
      'https://nas.home.arpa',
    ].forEach((value) => {
      expect(() => normalizeInstanceUrl(value, { label: 'GitLab' }), value).toThrow(
        'The URL of GitLab must use a public domain name, not an IP address or a local network name.',
      );
    });
  });
});

describe('readRepositoryPath()', () => {
  test('refuses a path that isn’t one, or has a dot part', () => {
    const regex = /^[\w.-]+\/[\w.-]+$/;

    expect(readRepositoryPath('acme/site', regex, 'Bad')).toBe('acme/site');
    ['acme', 'acme/..', './site', 42].forEach((value) => {
      expect(() => readRepositoryPath(value, regex, 'Bad')).toThrow('Bad');
    });
  });
});

describe('readOAuthApplication() and withOAuthApplication()', () => {
  const previous = { url: 'u', clientId: 'old', clientSecret: 'old-secret' };

  test('keeps the current application unless it’s replaced or removed', () => {
    expect(withOAuthApplication({ url: 'u' }, readOAuthApplication(undefined), previous)).toEqual(
      previous,
    );
    // …but not to another instance, whose admin would get its secret
    expect(withOAuthApplication({ url: 'other' }, undefined, previous)).toEqual({
      url: 'other',
      clientId: null,
      clientSecret: null,
    });
    expect(withOAuthApplication({ url: 'u' }, readOAuthApplication(null), previous)).toEqual({
      url: 'u',
      clientId: null,
      clientSecret: null,
    });
    expect(
      withOAuthApplication(
        { url: 'u' },
        readOAuthApplication({ client_id: 'new', client_secret: 'new-secret' }),
        previous,
      ),
    ).toEqual({ url: 'u', clientId: 'new', clientSecret: 'new-secret' });
    // Without a current connection, there’s nothing to keep
    expect(withOAuthApplication({ url: 'u' }, undefined, null)).toEqual({
      url: 'u',
      clientId: null,
      clientSecret: null,
    });
  });

  test('refuses an incomplete application', () => {
    expect(() => readOAuthApplication({ client_id: 'id' })).toThrow('needs an ID and a secret');
    expect(() => readOAuthApplication({ client_id: '', client_secret: 's' })).toThrow(HttpError);
  });
});

describe('getConnectionStatus()', () => {
  const summary = { url: 'https://git.example' };

  /**
   * Get the status with a check.
   * @param {() => Promise<Record<string, any>>} check Check.
   * @returns {Promise<Record<string, any>>} Status.
   */
  const getStatus = (check) =>
    getConnectionStatus({
      summary,
      /**
       * Get the connection.
       * @returns {Promise<Record<string, any>>} Connection.
       */
      loadConfig: async () => ({ token: 't' }),
      check,
    });

  test('adds what the check found to a working connection', async () => {
    await expect(getStatus(async () => ({ default_branch: 'main' }))).resolves.toEqual({
      status: 'ok',
      ...summary,
      default_branch: 'main',
    });
  });

  test('tells credentials that can’t be read from refused ones and an outage', async () => {
    await expect(
      getConnectionStatus({ summary, loadConfig: async () => null, check: async () => ({}) }),
    ).resolves.toEqual({ status: 'credentials_missing', ...summary });
    await expect(
      getStatus(async () => {
        throw new HttpError(400, 'invalid_token', 'Refused.');
      }),
    ).resolves.toEqual({ status: 'credentials_rejected', reason: 'invalid_token', ...summary });
    await expect(
      getStatus(async () => {
        throw new ProviderError('provider_error', 503, 'Down.');
      }),
    ).resolves.toEqual({ status: 'unreachable', ...summary });
    await expect(
      getStatus(async () => {
        throw new TypeError('fetch failed');
      }),
    ).resolves.toEqual({ status: 'unreachable', ...summary });
  });
});
