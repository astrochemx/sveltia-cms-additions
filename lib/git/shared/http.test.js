import { describe, expect, test } from 'vitest';

import { checkResponse, createProviderErrorClass, encodeSegments, nullIfNotFound } from './http.js';
import { getPullRequestState } from './pull-requests.js';

const TestError = createProviderErrorClass('TestError');
const args = { ErrorClass: TestError, label: 'Host' };

describe('checkResponse', () => {
  test('leaves the body of a success, which may not be JSON', async () => {
    const response = new Response('merged');

    await checkResponse(response, args);
    expect(response.bodyUsed).toBe(false);
  });

  test('throws the error of a failure', async () => {
    await expect(
      checkResponse(Response.json({ message: 'Nope' }, { status: 403 }), args),
    ).rejects.toThrow('Host responded with 403: Nope.');
  });
});

describe('nullIfNotFound', () => {
  test('passes a response on', async () => {
    await expect(nullIfNotFound(Promise.resolve({ id: 1 }))).resolves.toEqual({ id: 1 });
  });

  test('takes a 404 as nothing', async () => {
    await expect(nullIfNotFound(Promise.reject(new TestError(404, 'Gone')))).resolves.toBeNull();
  });

  test('throws any other error', async () => {
    await expect(nullIfNotFound(Promise.reject(new TestError(500, 'Down')))).rejects.toThrow(
      'Down',
    );
    await expect(nullIfNotFound(Promise.reject(new TypeError('Offline')))).rejects.toThrow(
      'Offline',
    );
  });
});

test('encodeSegments keeps the slashes', () => {
  expect(encodeSegments('cms/posts/a b#c')).toBe('cms/posts/a%20b%23c');
});

test.each([
  [{ merged: true, state: 'closed' }, 'merged'],
  [{ merged: false, state: 'open' }, 'open'],
  [{ merged: false, state: 'closed' }, 'closed'],
])('getPullRequestState(%j) is %s', (pull, state) => {
  expect(getPullRequestState(pull)).toBe(state);
});
