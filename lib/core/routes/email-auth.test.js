import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';

import { json } from '../../test/fake-fetch.js';
import { installFakeGitHub } from '../../test/fake-github.js';
import {
  ADMIN_SECRET,
  configureGitHubApp,
  createPrehash,
  db,
  failEmail,
  forgetRateLimits,
  getSentEmails,
  request,
  requestJson,
  resetState,
  signIn,
} from '../../test/helpers.js';
import { toBase64Url, toUtf8 } from '../crypto/encoding.js';

const ORIGIN = 'https://cms.example';
const REDIRECT_URI = `${ORIGIN}/admin/`;
const SENDER = { address: 'cms@example.com', name: 'Example CMS' };

/** @type {Awaited<ReturnType<typeof installFakeGitHub>>} */
let github;
/** @type {string} */
let adminToken;

/**
 * Send an admin request.
 * @param {string} method Method.
 * @param {string} path Path.
 * @param {Record<string, any>} [body] Body.
 * @returns {Promise<Response>} Response.
 */
const asAdmin = (method, path, body) =>
  requestJson(method, path, { body, token: adminToken, origin: ORIGIN });

/**
 * Create a user who can sign in with a link: one with an email, and a password of their own.
 * @param {Record<string, any>} [fields] Fields to create the user with instead.
 * @returns {Promise<any>} User.
 */
const createUser = async (fields = {}) => {
  const { user } = await (
    await asAdmin('POST', '/v1/users', {
      username: 'ada',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'editor',
      prehash: createPrehash(),
      ...fields,
    })
  ).json();

  // As if they had replaced the temporary password
  await db.run(`UPDATE "user" SET "mustChangePassword" = 0 WHERE id = ?`, [user.id]);

  return user;
};

/**
 * Create a PKCE verifier and its challenge.
 * @returns {Promise<{ verifier: string, challenge: string }>} Verifier and challenge.
 */
const createPkce = async () => {
  const verifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = toBase64Url(await crypto.subtle.digest('SHA-256', toUtf8(verifier)));

  return { verifier, challenge };
};

/**
 * Ask for a link like the CMS.
 * @param {string} login Username or email.
 * @param {object} [options] Options.
 * @param {Record<string, any>} [options.body] Body fields to send instead.
 * @param {string} [options.ip] Client IP address.
 * @param {{ verifier: string, challenge: string }} [options.pkce] PKCE verifier and challenge to
 * use instead of new ones.
 * @returns {Promise<{ response: Response, verifier: string }>} Response, and the PKCE verifier.
 */
const askForLink = async (login, { body = {}, ip, pkce } = {}) => {
  const { verifier, challenge } = pkce ?? (await createPkce());

  const response = await requestJson('POST', '/v1/auth/email-link', {
    body: {
      login,
      redirect_uri: REDIRECT_URI,
      state: 'cms-state',
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...body,
    },
    ip,
  });

  return { response, verifier };
};

/**
 * Get the link from an email.
 * @param {{ text: string }} email Email.
 * @returns {URL} Link.
 */
const getLink = ({ text }) => new URL(/** @type {string} */ (text.match(/https:\S+/)?.[0]));

/**
 * Exchange the code of a link for a session, like the CMS the link leads back to.
 * @param {URL} link Link.
 * @param {string} verifier PKCE verifier.
 * @returns {Promise<Response>} Response.
 */
const exchange = (link, verifier) =>
  requestJson('POST', '/v1/auth/token', {
    body: {
      grant_type: 'authorization_code',
      code: link.searchParams.get('code'),
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
    },
  });

/**
 * Get the short code from an email, as it shows it.
 * @param {{ text: string }} email Email.
 * @returns {string} Code, e.g. `1234-5678`.
 */
const getEmailCode = ({ text }) => /** @type {string} */ (text.match(/^\d{4}-\d{4}$/m)?.[0]);

/**
 * Exchange the short code of a link, typed into the CMS page that asked for the link.
 * @param {string} emailCode Code.
 * @param {string} verifier PKCE verifier.
 * @param {Record<string, any>} [body] Body fields to send instead.
 * @returns {Promise<Response>} Response.
 */
const exchangeEmailCode = (emailCode, verifier, body = {}) =>
  requestJson('POST', '/v1/auth/token', {
    body: {
      grant_type: 'email_code',
      email_code: emailCode,
      code_verifier: verifier,
      redirect_uri: REDIRECT_URI,
      ...body,
    },
  });

/**
 * Get the error code of a response.
 * @param {Response} response Response.
 * @returns {Promise<string | undefined>} Code.
 */
const getErrorCode = async (response) => (await response.json()).error?.code;

/**
 * Get the audit log entries of an action.
 * @param {string} action Action.
 * @returns {Promise<any[]>} Entries.
 */
const getAuditEntries = (action) =>
  db.all('SELECT * FROM audit_log WHERE action = ? ORDER BY id', [action]);

beforeEach(async () => {
  await resetState();
  github = await installFakeGitHub();

  const prehash = createPrehash();

  await requestJson('POST', '/v1/setup/admin', {
    body: { username: 'admin', prehash, allow_origin: true },
    token: ADMIN_SECRET,
    origin: ORIGIN,
  });
  adminToken = await signIn('admin', prehash);
  await configureGitHubApp(github);
  await asAdmin('PATCH', '/v1/settings', {
    email_sender: SENDER,
    sign_in_methods: { email: true },
    // As the CMS sends it from the page the admin is on
    cms_page: `${REDIRECT_URI}#/settings`,
  });
});

afterEach(() => {
  github.restore();
});

describe('POST /v1/auth/email-link', () => {
  test('sends a link that signs the user in, in the browser that asked for it', async () => {
    const user = await createUser();
    const { response, verifier } = await askForLink('Ada');

    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toEqual({ accepted: true });

    const emails = await getSentEmails();

    expect(emails).toEqual([
      {
        from: SENDER,
        to: 'ada@example.com',
        subject: 'Sign in to the CMS at cms.example',
        text: expect.stringContaining('as ada:'),
      },
    ]);

    const link = getLink(emails[0]);

    expect(link.origin + link.pathname).toBe(REDIRECT_URI);
    expect(link.searchParams.get('state')).toBe('cms-state');
    await expect(getAuditEntries('auth.email_link')).resolves.toMatchObject([
      { actor_id: null, target: user.id },
    ]);

    const result = await exchange(link, verifier);

    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toMatchObject({
      refresh_token: expect.stringMatching(/\./),
      user: { username: 'ada' },
      git: { kind: 'installation' },
    });

    // Once only
    expect((await exchange(link, verifier)).status).toBe(400);
  });

  test('finds the user by email, whatever its case', async () => {
    await createUser();
    await askForLink(' ADA@Example.com ');

    await expect(getSentEmails()).resolves.toMatchObject([{ to: 'ada@example.com' }]);
  });

  test('doesn’t work without the verifier of the browser that asked for it', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    // e.g. someone the email was forwarded to, who asked for a link of their own
    const other = await createPkce();
    const response = await exchange(getLink(email), other.verifier);

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'invalid_grant' } });
    // The code is gone, so the right verifier doesn’t help any more
    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('gives the same answer, and sends nothing, for someone who can’t have a link', async () => {
    await createUser({ username: 'no-email', email: null });

    const gone = await createUser({ username: 'gone', email: 'gone@example.com' });

    await asAdmin('PATCH', `/v1/users/${gone.id}`, { disabled: true });

    // A temporary password has to be changed first, with the password
    await asAdmin('POST', '/v1/users', {
      username: 'temp',
      name: 'Temp',
      email: 'temp@example.com',
      role: 'editor',
      prehash: createPrehash(),
    });

    const responses = await Promise.all(
      ['nobody', 'nobody@example.com', 'no-email', 'gone', 'temp@example.com'].map(
        async (login) => (await askForLink(login)).response,
      ),
    );

    responses.forEach((response) => {
      expect(response.status).toBe(202);
    });
    await expect(getSentEmails()).resolves.toEqual([]);
  });

  test('stops working after 15 minutes', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();
    const [{ expires_at: expiresAt }] = await db.all('SELECT expires_at FROM auth_code');

    expect(expiresAt - Date.now()).toBeGreaterThan(14 * 60 * 1000);
    expect(expiresAt - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000);

    await db.run('UPDATE auth_code SET expires_at = ?', [Date.now() - 1]);

    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('stops working once an admin changes the email address', async () => {
    const user = await createUser();
    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    // The same address, written another way, isn’t a change
    await asAdmin('PATCH', `/v1/users/${user.id}`, { email: 'ADA@example.com' });
    await expect(db.all('SELECT * FROM auth_code')).resolves.toHaveLength(1);

    await asAdmin('PATCH', `/v1/users/${user.id}`, { email: 'ada@example.org' });

    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('logs an email that couldn’t be sent, and gives the same answer', async () => {
    const user = await createUser();

    failEmail('recipient_not_allowed');

    const { response } = await askForLink('ada');

    expect(response.status).toBe(202);
    await expect(getSentEmails()).resolves.toEqual([]);
    await expect(getAuditEntries('auth.email_link_failed')).resolves.toMatchObject([
      { target: user.id, meta: JSON.stringify({ error: 'recipient_not_allowed' }) },
    ]);
  });

  test('limits how often a link can be asked for', async () => {
    await createUser();

    const statuses = [];

    for (let index = 0; index < 6; index += 1) {
      // From different clients, so only the limit on the username counts
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await askForLink('ada', { ip: `198.51.100.${index + 10}` })).response.status);
    }

    expect(statuses).toEqual([202, 202, 202, 202, 202, 429]);
    // The same for a username nobody has, so the limit doesn’t tell
    expect((await askForLink('nobody', { ip: '198.51.100.30' })).response.status).toBe(202);
    await expect(getSentEmails()).resolves.toHaveLength(5);
  });

  test('only leads to a domain allowed without a wildcard', async () => {
    await createUser();
    await asAdmin('PATCH', '/v1/settings', { allowed_domains: ['cms.example', '*.example.org'] });

    const { response } = await askForLink('ada', {
      body: { redirect_uri: 'https://www.example.org/admin/' },
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'invalid_redirect_uri' },
    });
    await expect(getSentEmails()).resolves.toEqual([]);
  });

  test('only leads to the CMS page an admin has saved the settings from', async () => {
    await createUser();

    /**
     * Get the error code a link to a page is refused with.
     * @param {string} redirectUri Page.
     * @returns {Promise<string | undefined>} Code, or `undefined` if it isn’t refused.
     */
    const getCode = async (redirectUri) => {
      const { response } = await askForLink('ada', { body: { redirect_uri: redirectUri } });

      return response.status === 202 ? undefined : (await response.json()).error.code;
    };

    // Another page on the domain, e.g. one that gives its URL away to an analytics service
    await expect(getCode(`${ORIGIN}/blog/`)).resolves.toBe('unknown_cms_page');
    await expect(getCode(`${REDIRECT_URI}#/collections`)).resolves.toBe('unknown_cms_page');
    // The CMS’s own query is fine
    await expect(getCode(`${REDIRECT_URI}?sign_in=email`)).resolves.toBeUndefined();
    // And so is the page opened at its index
    await expect(getCode(`${REDIRECT_URI}index.html?sign_in=email`)).resolves.toBeUndefined();
    await expect(getSentEmails()).resolves.toHaveLength(2);
  });

  test('sends a user at most 10 links a day, without telling', async () => {
    await createUser();

    const statuses = [];

    for (let index = 0; index < 12; index += 1) {
      // Under every limit but the user’s, as if each request came an hour after the last
      // eslint-disable-next-line no-await-in-loop
      await forgetRateLimits('email_link:login:');
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await askForLink('ada', { ip: `198.51.100.${index + 10}` })).response.status);
    }

    expect(statuses).toEqual(Array(12).fill(202));
    await expect(getSentEmails()).resolves.toHaveLength(10);
  });

  test('checks the request', async () => {
    /**
     * Get the error code of a request.
     * @param {Record<string, any>} body Body fields.
     * @param {string} [login] Login.
     * @returns {Promise<string>} Code.
     */
    const getCode = async (body, login = 'ada') =>
      (await (await askForLink(login, { body })).response.json()).error.code;

    await expect(getCode({}, '')).resolves.toBe('invalid_request');
    await expect(getCode({}, 'a'.repeat(255))).resolves.toBe('invalid_request');
    await expect(getCode({ login: 42 })).resolves.toBe('invalid_request');
    // The link has to lead to an allowed domain
    await expect(getCode({ redirect_uri: 'https://evil.example/admin/' })).resolves.toBe(
      'invalid_redirect_uri',
    );
    await expect(getCode({ code_challenge: 'short' })).resolves.toBe('invalid_request');
    await expect(getCode({ state: 42 })).resolves.toBe('invalid_request');
  });

  test('refuses a page with a username, a password or too long a URL', async () => {
    await createUser();

    const codes = await Promise.all(
      [
        'https://text@cms.example/admin/',
        'https://:secret@cms.example/admin/',
        `${REDIRECT_URI}?q=${'a'.repeat(2000)}`,
      ].map(async (redirectUri) =>
        getErrorCode((await askForLink('ada', { body: { redirect_uri: redirectUri } })).response),
      ),
    );

    expect(codes).toEqual(Array(3).fill('invalid_redirect_uri'));
    await expect(getSentEmails()).resolves.toEqual([]);
  });

  test('keeps the query of the page it leads to', async () => {
    await createUser();

    const { response } = await askForLink('ada', {
      body: { redirect_uri: `${REDIRECT_URI}?method=email` },
    });

    expect(response.status).toBe(202);
    expect(getLink((await getSentEmails())[0]).search).toMatch(/^\?method=email&code=/);
  });

  test('sends nothing, without saying so, while it’s off or email can’t be sent', async () => {
    await createUser();
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });

    const off = (await askForLink('ada')).response;

    expect(off.status).toBe(202);
    await expect(off.json()).resolves.toEqual({ accepted: true });

    // Turned on, but without a sender any more
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: true } });
    await asAdmin('PATCH', '/v1/settings', { email_sender: null });

    expect((await askForLink('ada')).response.status).toBe(202);
    await expect(getSentEmails()).resolves.toEqual([]);
    await expect(db.all('SELECT * FROM auth_code')).resolves.toEqual([]);
  });
});

describe('short code', () => {
  test('signs the user in, in the browser that asked for the link, instead of the link', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();
    const emailCode = getEmailCode(email);

    expect(emailCode).toMatch(/^\d{4}-\d{4}$/);
    expect(email.text).toContain('Never give the code to anyone');

    const response = await exchangeEmailCode(emailCode, verifier);

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      refresh_token: expect.stringMatching(/\./),
      user: { username: 'ada' },
    });

    // Once only, and the link goes with it
    await expect(getErrorCode(await exchangeEmailCode(emailCode, verifier))).resolves.toBe(
      'invalid_grant',
    );
    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('takes the code as typed, with spaces or without the hyphen', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const digits = getEmailCode((await getSentEmails())[0]).replace('-', '');

    expect(
      (await exchangeEmailCode(` ${digits.slice(0, 4)} ${digits.slice(4)} `, verifier)).status,
    ).toBe(200);
  });

  test('goes once the link is used', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    expect((await exchange(getLink(email), verifier)).status).toBe(200);
    await expect(
      getErrorCode(await exchangeEmailCode(getEmailCode(email), verifier)),
    ).resolves.toBe('invalid_grant');
  });

  test('allows three guesses, after which the code and the link are gone', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();
    const emailCode = getEmailCode(email);
    const wrong = emailCode === '0000-0000' ? '1111-1111' : '0000-0000';

    await expect(getErrorCode(await exchangeEmailCode(wrong, verifier))).resolves.toBe(
      'invalid_email_code',
    );
    await expect(getErrorCode(await exchangeEmailCode(wrong, verifier))).resolves.toBe(
      'invalid_email_code',
    );
    await expect(getErrorCode(await exchangeEmailCode(wrong, verifier))).resolves.toBe(
      'invalid_grant',
    );
    await expect(getErrorCode(await exchangeEmailCode(emailCode, verifier))).resolves.toBe(
      'invalid_grant',
    );
    expect((await exchange(getLink(email), verifier)).status).toBe(400);
  });

  test('can’t be guessed more than three times at once', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const emailCode = getEmailCode((await getSentEmails())[0]);

    // Ten wrong codes, leaving out the right one should it be among them
    const guesses = Array.from({ length: 10 }, (_, index) =>
      String(index)
        .repeat(8)
        .replace(/^(\d{4})/, '$1-'),
    ).filter((guess) => guess !== emailCode);

    const codes = await Promise.all(
      guesses.map(async (guess) => getErrorCode(await exchangeEmailCode(guess, verifier))),
    );

    expect(codes.filter((code) => code === 'invalid_email_code')).toHaveLength(2);
    await expect(db.all('SELECT * FROM auth_code')).resolves.toEqual([]);
  });

  /**
   * Ask for a link as `ada`, and get what’s needed to use it.
   * @returns {Promise<{ verifier: string, link: string, emailCode: string, wrong: string }>} The
   * verifier, the link, the short code and a wrong one.
   */
  const askAsAda = async () => {
    await forgetRateLimits('email_link:login:');

    const { verifier } = await askForLink('ada');
    const email = /** @type {any} */ ((await getSentEmails()).at(-1));
    const emailCode = getEmailCode(email);

    return {
      verifier,
      link: getLink(email),
      emailCode,
      wrong: emailCode === '0000-0000' ? '1111-1111' : '0000-0000',
    };
  };

  /**
   * Run a function a number of times, one after another.
   * @param {number} count Times.
   * @param {(index: number) => Promise<any>} run Function.
   * @returns {Promise<any>} Last result.
   */
  const repeat = (count, run) =>
    Array.from({ length: count }).reduce(async (previous, _, index) => {
      await previous;

      return run(index);
    }, Promise.resolve(undefined));

  /**
   * Guess wrong a number of times at the codes of new links, at most two per link.
   * @param {number} count Guesses.
   * @returns {Promise<void>}
   */
  const guessWrong = (count) =>
    repeat(Math.ceil(count / 2), async (link) => {
      const { verifier, wrong } = await askAsAda();

      await repeat(Math.min(count - link * 2, 2), async () => {
        await expect(getErrorCode(await exchangeEmailCode(wrong, verifier))).resolves.toBe(
          'invalid_email_code',
        );
      });
    });

  test('refuses short codes after five wrong guesses across links, but not the link', async () => {
    await createUser();
    await guessWrong(5);

    const { verifier, link, emailCode, wrong } = await askAsAda();

    // The same answer, right or wrong
    await expect(getErrorCode(await exchangeEmailCode(wrong, verifier))).resolves.toBe(
      'invalid_grant',
    );
    await expect(getErrorCode(await exchangeEmailCode(emailCode, verifier))).resolves.toBe(
      'invalid_grant',
    );
    expect((await exchange(link, verifier)).status).toBe(200);
  });

  test('counts the last wrong guess of a link too', async () => {
    await createUser();

    const first = await askAsAda();

    await repeat(3, () => exchangeEmailCode(first.wrong, first.verifier));

    await guessWrong(2);

    const { verifier, emailCode } = await askAsAda();

    await expect(getErrorCode(await exchangeEmailCode(emailCode, verifier))).resolves.toBe(
      'invalid_grant',
    );
  });

  test('doesn’t count right guesses', async () => {
    await createUser();
    await guessWrong(4);

    await repeat(3, async () => {
      const { verifier, emailCode } = await askAsAda();

      expect((await exchangeEmailCode(emailCode, verifier)).status).toBe(200);
    });
  });

  test('doesn’t work in another browser, from another page, or once it has expired', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');
    const emailCode = getEmailCode((await getSentEmails())[0]);

    // e.g. someone the email was forwarded to, who doesn’t have the verifier
    const other = await createPkce();

    await expect(getErrorCode(await exchangeEmailCode(emailCode, other.verifier))).resolves.toBe(
      'invalid_grant',
    );
    await expect(
      getErrorCode(
        await exchangeEmailCode(emailCode, verifier, { redirect_uri: `${ORIGIN}/blog/` }),
      ),
    ).resolves.toBe('invalid_grant');

    await db.run('UPDATE auth_code SET expires_at = ?', [Date.now() - 1]);

    await expect(getErrorCode(await exchangeEmailCode(emailCode, verifier))).resolves.toBe(
      'invalid_grant',
    );
  });

  test('is checked against the last link asked for with the same challenge only', async () => {
    await createUser();
    await createUser({ username: 'bob', email: 'bob@example.com' });

    // A challenge reused for links to two people, by whoever asked for them, so that one guess
    // would otherwise be checked against both codes
    const pkce = await createPkce();

    await askForLink('ada', { pkce });

    const [first] = await getSentEmails();

    await askForLink('bob', { pkce });

    const [, second] = await getSentEmails();

    await expect(db.all('SELECT * FROM auth_code')).resolves.toHaveLength(1);
    expect((await exchange(getLink(first), pkce.verifier)).status).toBe(400);

    const response = await exchangeEmailCode(getEmailCode(second), pkce.verifier);

    await expect(response.json()).resolves.toMatchObject({ user: { username: 'bob' } });
  });

  test('leaves the codes without a short code alone', async () => {
    const user = await createUser();
    const pkce = await createPkce();

    // e.g. of a sign-in through the Git provider, with the same challenge
    await db.run(
      'INSERT INTO auth_code (code_hash, user_id, code_challenge, redirect_uri, expires_at) ' +
        'VALUES (?, ?, ?, ?, ?)',
      ['other-code-hash', user.id, pkce.challenge, REDIRECT_URI, Date.now() + 60 * 1000],
    );

    await askForLink('ada', { pkce });

    const emailCode = getEmailCode((await getSentEmails())[0]);

    await expect(db.all('SELECT code_hash FROM auth_code ORDER BY otp_hash')).resolves.toEqual([
      { code_hash: 'other-code-hash' },
      { code_hash: expect.not.stringMatching(/^other-code-hash$/) },
    ]);

    // The short code is taken, and only its own row goes
    expect((await exchangeEmailCode(emailCode, pkce.verifier)).status).toBe(200);
    await expect(db.all('SELECT code_hash, otp_attempts FROM auth_code')).resolves.toEqual([
      { code_hash: 'other-code-hash', otp_attempts: 0 },
    ]);
    // Nor can that one be taken with a short code
    await expect(getErrorCode(await exchangeEmailCode(emailCode, pkce.verifier))).resolves.toBe(
      'invalid_grant',
    );
  });

  test('checks the request', async () => {
    await createUser();

    const { verifier } = await askForLink('ada');

    // Sent by now
    await getSentEmails();
    await expect(getErrorCode(await exchangeEmailCode('1234', verifier))).resolves.toBe(
      'invalid_grant',
    );
    await expect(getErrorCode(await exchangeEmailCode('four-five', verifier))).resolves.toBe(
      'invalid_grant',
    );
    await expect(
      getErrorCode(await exchangeEmailCode(/** @type {any} */ (12345678), verifier)),
    ).resolves.toBe('invalid_grant');
    await expect(getErrorCode(await exchangeEmailCode('1234-5678', ''))).resolves.toBe(
      'invalid_grant',
    );
    // None of these counted as a guess
    await expect(db.all('SELECT otp_attempts FROM auth_code')).resolves.toEqual([
      { otp_attempts: 0 },
    ]);
  });
});

describe('/version', () => {
  test('offers the email link while it can work', async () => {
    /**
     * Get the sign-in methods `/version` offers.
     * @param {string} [origin] Origin of the CMS asking, or an empty string for none.
     * @returns {Promise<string[]>} Methods.
     */
    const getMethods = async (origin = ORIGIN) =>
      (await (await request('/version', origin ? { headers: { Origin: origin } } : {})).json())
        .sign_in_methods;

    await expect(getMethods()).resolves.toEqual(['password', 'email']);
    // Not on an origin without a CMS page saved from, where a link would be refused
    await asAdmin('PATCH', '/v1/settings', { allowed_domains: ['cms.example', 'localhost'] });
    await expect(getMethods('http://localhost:5173')).resolves.toEqual(['password']);
    // Listed when the origin isn’t known, e.g. for a request from a script
    await expect(getMethods('')).resolves.toEqual(['password', 'email']);

    await asAdmin('PATCH', '/v1/settings', { email_sender: null });
    await expect(getMethods()).resolves.toEqual(['password']);

    await asAdmin('PATCH', '/v1/settings', { email_sender: SENDER });
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });
    await expect(getMethods()).resolves.toEqual(['password']);
  });

  test('offers the email-only sign-in page while the email link works', async () => {
    /**
     * Get the sign-in page’s layout `/version` gives.
     * @param {string} [origin] Origin of the CMS asking.
     * @returns {Promise<string>} Layout.
     */
    const getPage = async (origin = ORIGIN) =>
      (await (await request('/version', { headers: { Origin: origin } })).json()).sign_in_page;

    await expect(getPage()).resolves.toBe('default');

    const response = await asAdmin('PATCH', '/v1/settings', { sign_in_page: 'email' });

    await expect(response.json()).resolves.toMatchObject({ sign_in_page: 'email' });
    await expect(getPage()).resolves.toBe('email');
    // Not where the link doesn’t work, so the page always offers a way in
    await asAdmin('PATCH', '/v1/settings', { allowed_domains: ['cms.example', 'localhost'] });
    await expect(getPage('http://localhost:5173')).resolves.toBe('default');

    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });
    await expect(getPage()).resolves.toBe('default');
    // Kept meanwhile
    await expect((await asAdmin('GET', '/v1/settings')).json()).resolves.toMatchObject({
      sign_in_page: 'email',
    });

    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: true } });
    await expect(getPage()).resolves.toBe('email');

    await asAdmin('PATCH', '/v1/settings', { sign_in_page: 'default' });
    await expect(getPage()).resolves.toBe('default');
  });

  test('checks the sign-in page’s layout', async () => {
    const response = await asAdmin('PATCH', '/v1/settings', { sign_in_page: 'link' });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'invalid_sign_in_page' },
    });
  });
});

describe('users without a password', () => {
  test('can be added with only an email address, and sign in with a link', async () => {
    const response = await asAdmin('POST', '/v1/users', {
      username: 'ada',
      name: 'Ada',
      email: 'ada@example.com',
      role: 'editor',
    });

    expect(response.status).toBe(201);

    const { user } = await response.json();

    expect(user).toMatchObject({ username: 'ada', must_change_password: false });

    const { users } = await (await asAdmin('GET', '/v1/users')).json();

    expect(users.find((/** @type {any} */ { id }) => id === user.id).sign_in_methods).toEqual([
      'email',
    ]);

    const { verifier } = await askForLink('ada');
    const [email] = await getSentEmails();

    expect((await exchange(getLink(email), verifier)).status).toBe(200);
  });

  test('can’t be added without an email address, or while the email link is off', async () => {
    /**
     * Add a user without a password or an account on the provider.
     * @param {Record<string, any>} fields Fields.
     * @returns {Promise<string | undefined>} Error code, if any.
     */
    const add = async (fields) =>
      getErrorCode(await asAdmin('POST', '/v1/users', { name: 'Ada', role: 'editor', ...fields }));

    await expect(add({ username: 'ada' })).resolves.toBe('invalid_body');

    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });
    await expect(add({ username: 'ada', email: 'ada@example.com' })).resolves.toBe('invalid_body');
  });

  test('aren’t listed as signing in by email while it’s off or they have no address', async () => {
    const withEmail = await createUser();
    const withoutEmail = await createUser({ username: 'bob', email: null });

    /**
     * Get a user’s sign-in methods, as the user list shows them.
     * @param {string} id User ID.
     * @returns {Promise<string[]>} Methods.
     */
    const getMethods = async (id) =>
      (await (await asAdmin('GET', '/v1/users')).json()).users.find(
        (/** @type {any} */ user) => user.id === id,
      ).sign_in_methods;

    await expect(getMethods(withEmail.id)).resolves.toEqual(['password', 'email']);
    await expect(getMethods(withoutEmail.id)).resolves.toEqual(['password']);

    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });
    await expect(getMethods(withEmail.id)).resolves.toEqual(['password']);
  });
});

describe('email settings', () => {
  test('sets and clears the sender', async () => {
    const response = await asAdmin('PATCH', '/v1/settings', {
      email_sender: { address: 'Robot@Example.com', name: ' Robot ' },
    });

    await expect(response.json()).resolves.toMatchObject({
      email: { available: true, sender: { address: 'robot@example.com', name: 'Robot' } },
    });

    // The name is optional
    await expect(
      (
        await asAdmin('PATCH', '/v1/settings', { email_sender: { address: 'r@example.com' } })
      ).json(),
    ).resolves.toMatchObject({ email: { sender: { address: 'r@example.com', name: '' } } });

    await expect(
      (await asAdmin('PATCH', '/v1/settings', { email_sender: null })).json(),
    ).resolves.toMatchObject({ email: { sender: null } });
  });

  test('checks the sender', async () => {
    /**
     * Get the error code of a sender.
     * @param {unknown} sender Sender.
     * @returns {Promise<string>} Code.
     */
    const getCode = async (sender) =>
      (await (await asAdmin('PATCH', '/v1/settings', { email_sender: sender })).json()).error.code;

    await expect(getCode({})).resolves.toBe('invalid_email_sender');
    await expect(getCode('cms@example.com')).resolves.toBe('invalid_email_sender');
    await expect(getCode({ address: 'not an address' })).resolves.toBe('invalid_email');
    await expect(getCode({ address: 'cms@example.com', name: 'Line\nBreak' })).resolves.toBe(
      'invalid_email_sender',
    );
    await expect(getCode({ address: 'cms@example.com', name: 'x'.repeat(101) })).resolves.toBe(
      'invalid_email_sender',
    );
    await expect(getCode({ address: 'cms@example.com', name: 42 })).resolves.toBe(
      'invalid_email_sender',
    );
  });

  test('turns the email link on only once email can be sent, leaving the others as they are', async () => {
    await asAdmin('PATCH', '/v1/settings', {
      email_sender: null,
      sign_in_methods: { email: false, github: true },
    });

    const refused = await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: true } });

    expect(refused.status).toBe(409);
    await expect(refused.json()).resolves.toMatchObject({
      error: { code: 'email_sign_in_unavailable' },
    });

    // With the sender in the same request
    const response = await asAdmin('PATCH', '/v1/settings', {
      email_sender: SENDER,
      sign_in_methods: { email: true },
    });

    await expect(response.json()).resolves.toMatchObject({
      sign_in_methods: { github: true, email: true },
    });

    // A CMS that only knows the provider’s method leaves the email link on
    await expect(
      (await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { github: false } })).json(),
    ).resolves.toMatchObject({ sign_in_methods: { github: false, email: true } });

    // Neither, or not a boolean
    expect((await asAdmin('PATCH', '/v1/settings', { sign_in_methods: {} })).status).toBe(400);
    expect(
      (await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: 'yes' } })).status,
    ).toBe(400);
  });

  test('sends a test email to the admin', async () => {
    /**
     * Send a test email.
     * @returns {Promise<Response>} Response.
     */
    const sendTest = () => asAdmin('POST', '/v1/settings/email/test');

    const noEmail = await sendTest();

    expect(noEmail.status).toBe(409);
    await expect(noEmail.json()).resolves.toMatchObject({ error: { code: 'no_email' } });

    await db.run(`UPDATE "user" SET email = 'admin@example.com' WHERE username = 'admin'`);

    const response = await sendTest();

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ sent: true, to: 'admin@example.com' });
    await expect(getSentEmails()).resolves.toMatchObject([
      { from: SENDER, to: 'admin@example.com', subject: 'Test email from Sveltia CMS Additions' },
    ]);
    await expect(getAuditEntries('settings.email_test')).resolves.toMatchObject([{ meta: null }]);

    // The platform’s reason it couldn’t be sent
    failEmail('sender_not_verified');

    const failed = await sendTest();

    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toMatchObject({
      error: { code: 'email_sender_not_verified' },
    });
    await expect(getAuditEntries('settings.email_test')).resolves.toMatchObject([
      { meta: null },
      { meta: JSON.stringify({ error: 'sender_not_verified' }) },
    ]);

    // Without a sender
    failEmail(null);
    await asAdmin('PATCH', '/v1/settings', { email_sender: null });

    const unavailable = await sendTest();

    expect(unavailable.status).toBe(409);
    await expect(unavailable.json()).resolves.toMatchObject({
      error: { code: 'email_unavailable' },
    });
  });

  test('limits the test emails', async () => {
    await db.run(`UPDATE "user" SET email = 'admin@example.com' WHERE username = 'admin'`);

    const statuses = [];

    for (let index = 0; index < 6; index += 1) {
      // eslint-disable-next-line no-await-in-loop
      statuses.push((await asAdmin('POST', '/v1/settings/email/test')).status);
    }

    expect(statuses).toEqual([200, 200, 200, 200, 200, 429]);
  });
});

describe('email providers', () => {
  /** @type {any[]} */
  let providerEmails;
  /** @type {Response | undefined} */
  let providerAnswer;
  /** @type {any} */
  let previousFetch;

  // The fake GitHub has `fetch` already, which a second spy would replace, so the providers are
  // answered here, and anything else is left to it
  beforeEach(() => {
    providerEmails = [];
    providerAnswer = undefined;
    previousFetch = vi.mocked(globalThis.fetch).getMockImplementation();
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const providerRequest = new Request(input, init);
      const url = new URL(providerRequest.url);

      if (!['https://api.resend.com', 'https://api.postmarkapp.com'].includes(url.origin)) {
        return previousFetch(input, init);
      }

      providerEmails.push({
        url: url.href,
        key: providerRequest.headers.get('authorization'),
        body: await providerRequest.json(),
      });

      return providerAnswer ?? json({ id: 'email-1' });
    });
  });

  afterEach(() => {
    vi.mocked(globalThis.fetch).mockImplementation(previousFetch);
  });

  test('sends through a provider with its API key, which is never given back', async () => {
    const response = await asAdmin('PATCH', '/v1/settings', {
      email_provider: 'resend',
      email_api_key: ' re_secret ',
    });

    const settings = await response.text();

    expect(settings).not.toContain('re_secret');
    expect(JSON.parse(settings).email).toMatchObject({
      available: true,
      provider: 'resend',
      api_key_set: true,
    });
    // Nor logged
    expect(JSON.stringify(await getAuditEntries('settings.update'))).not.toContain('re_secret');

    await createUser();

    const { verifier } = await askForLink('ada');

    // Not through the platform
    await expect(getSentEmails()).resolves.toEqual([]);
    expect(providerEmails).toMatchObject([
      {
        url: 'https://api.resend.com/emails',
        key: 'Bearer re_secret',
        body: { from: '"Example CMS" <cms@example.com>', to: 'ada@example.com' },
      },
    ]);

    const link = new URL(
      /** @type {string} */ (providerEmails[0].body.text.match(/https:\S+/)?.[0]),
    );

    expect((await exchange(link, verifier)).status).toBe(200);
  });

  test('sends a test email through the provider, and says why it failed', async () => {
    await asAdmin('PATCH', '/v1/settings', { email_provider: 'postmark', email_api_key: 'pm-1' });

    const { users } = await (await asAdmin('GET', '/v1/users')).json();
    const admin = users.find((/** @type {any} */ user) => user.username === 'admin');

    await asAdmin('PATCH', `/v1/users/${admin.id}`, { email: 'admin@example.com' });
    providerAnswer = json({ ErrorCode: 0, Message: 'OK' });
    expect((await asAdmin('POST', '/v1/settings/email/test')).status).toBe(200);
    expect(providerEmails).toMatchObject([
      { url: 'https://api.postmarkapp.com/email', body: { To: 'admin@example.com' } },
    ]);

    providerAnswer = json({ ErrorCode: 10, Message: 'Bad token.' }, 401);

    const failed = await asAdmin('POST', '/v1/settings/email/test');

    expect(failed.status).toBe(502);
    await expect(failed.json()).resolves.toMatchObject({
      error: { code: 'email_api_key_rejected' },
    });
  });

  test('needs an API key for a provider, of its own', async () => {
    /**
     * Get the error code of a change.
     * @param {Record<string, any>} body Body.
     * @returns {Promise<string | undefined>} Code.
     */
    const getCode = async (body) => getErrorCode(await asAdmin('PATCH', '/v1/settings', body));

    await expect(getCode({ email_provider: 'resend' })).resolves.toBe('email_api_key_required');
    await expect(getCode({ email_provider: 'mailgun' })).resolves.toBe('invalid_email_provider');
    await expect(getCode({ email_api_key: 'key-1' })).resolves.toBe('invalid_email_api_key');
    await expect(getCode({ email_provider: 'resend', email_api_key: 'a\nb' })).resolves.toBe(
      'invalid_email_api_key',
    );
    await expect(getCode({ email_provider: 'resend', email_api_key: '  ' })).resolves.toBe(
      'invalid_email_api_key',
    );

    await expect(getCode({ email_provider: 'resend', email_api_key: 'key-1' })).resolves.toBe(
      undefined,
    );
    // Kept while the provider stays the same, which can then be saved again without it
    await expect(getCode({ email_provider: 'resend' })).resolves.toBe(undefined);
    // But not for another provider
    await expect(getCode({ email_provider: 'postmark' })).resolves.toBe('email_api_key_required');
    // Nor removed while it’s needed
    await expect(getCode({ email_api_key: null })).resolves.toBe('email_api_key_required');
  });

  test('forgets the API key when going back to the platform', async () => {
    await asAdmin('PATCH', '/v1/settings', { email_provider: 'resend', email_api_key: 'key-1' });

    const response = await asAdmin('PATCH', '/v1/settings', { email_provider: 'platform' });

    await expect(response.json()).resolves.toMatchObject({
      email: { provider: 'platform', api_key_set: false },
    });
    // Needs a key again
    await expect(
      getErrorCode(await asAdmin('PATCH', '/v1/settings', { email_provider: 'resend' })),
    ).resolves.toBe('email_api_key_required');
  });

  test('turns the email link on with a provider set in the same request', async () => {
    await asAdmin('PATCH', '/v1/settings', { sign_in_methods: { email: false } });

    const response = await asAdmin('PATCH', '/v1/settings', {
      sign_in_methods: { email: true },
      email_provider: 'resend',
      email_api_key: 'key-1',
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ sign_in_methods: { email: true } });
  });
});
