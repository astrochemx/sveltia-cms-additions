import { validateEmail } from './auth/users.js';
import { EmailError } from './email-error.js';
import { HttpError } from './http/errors.js';
import { sendThroughProvider } from './mailers/http.js';
import { postmark } from './mailers/postmark.js';
import { resend } from './mailers/resend.js';
import {
  getSecretSetting,
  getSetting,
  hasSecretSetting,
  setSecretSetting,
  setSetting,
} from './settings.js';
import { hasControlCharacters } from './text.js';

/**
 * Sending email through the platform’s mailer, or an email provider’s HTTP API with an API key an
 * admin has saved, from the sender an admin has set. Nothing is sent until both are there.
 * @import { Database, DataKeys, Mailer, Platform } from '../types.js';
 * @import { HttpEmailProvider } from './mailers/http.js';
 */

/**
 * Setting key of the sender.
 */
const EMAIL_SENDER_SETTING = 'email_sender';

/**
 * Longest sender name.
 */
const MAX_SENDER_NAME_LENGTH = 100;

/**
 * The address emails come from.
 * @typedef {object} EmailSender
 * @property {string} address Address, on a domain the platform can send from.
 * @property {string} name Display name, or an empty string for none.
 */

/**
 * Get the sender.
 * @param {Database} db Database.
 * @returns {Promise<EmailSender | null>} Sender, if an admin has set one.
 */
const getEmailSender = async (db) => (await getSetting(db, EMAIL_SENDER_SETTING)) ?? null;

/**
 * Check the sender sent by an admin.
 * @param {unknown} value Value: `{ address, name }`, or `null` for none.
 * @returns {EmailSender | null} Sender.
 * @throws {HttpError} If it’s invalid.
 */
export const validateEmailSender = (value) => {
  if (value === null) {
    return null;
  }

  const { address, name = '' } = /** @type {any} */ (value ?? {});

  if (typeof address !== 'string' || !address) {
    throw new HttpError(400, 'invalid_email_sender', '`email_sender.address` is required.');
  }

  if (
    typeof name !== 'string' ||
    name.length > MAX_SENDER_NAME_LENGTH ||
    // A header value
    hasControlCharacters(name)
  ) {
    throw new HttpError(
      400,
      'invalid_email_sender',
      `\`email_sender.name\` must be a single line of up to ${MAX_SENDER_NAME_LENGTH} characters.`,
    );
  }

  return {
    address: /** @type {string} */ (validateEmail(address)),
    name: name.trim(),
  };
};

/**
 * Set the sender.
 * @param {Database} db Database.
 * @param {EmailSender | null} sender Sender, or `null` for none.
 * @param {object} options Options.
 * @param {string} options.actorId ID of the admin making the change.
 * @returns {Promise<void>}
 */
export const setEmailSender = async (db, sender, { actorId }) => {
  await setSetting(db, EMAIL_SENDER_SETTING, sender, { actorId });
};

/**
 * Setting key of the CMS pages a link sent by email may lead to, one per origin, each recorded when
 * an admin saves the settings from it.
 */
const CMS_PAGES_SETTING = 'cms_pages';

/**
 * Most CMS pages kept, which is far more origins than a site uses, e.g. production and localhost.
 */
const MAX_CMS_PAGES = 20;

/**
 * Get the CMS pages a link sent by email may lead to.
 * @param {Database} db Database.
 * @returns {Promise<string[]>} Pages, each an origin and a path, e.g.
 * `https://example.com/admin/`.
 */
export const getCmsPages = async (db) => (await getSetting(db, CMS_PAGES_SETTING)) ?? [];

/**
 * Check the CMS page an admin is saving the settings from, as the CMS sends it.
 * @param {unknown} value Value: the page’s URL.
 * @param {string | undefined} origin Origin of the request, which the page has to be on, so only a
 * page the admin is on can be recorded.
 * @returns {string} Page: its origin and path, without the query or fragment.
 * @throws {HttpError} If it’s invalid, or on another origin.
 */
export const validateCmsPage = (value, origin) => {
  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : undefined;

  // The origin a browser sends is always HTTP(S), so that’s what the page’s has to be too
  if (!url || url.origin !== origin) {
    throw new HttpError(400, 'invalid_cms_page', '`cms_page` must be the URL of the CMS page.');
  }

  return `${url.origin}${url.pathname}`;
};

/**
 * Record a CMS page a link sent by email may lead to, in place of the one recorded before on the
 * same origin.
 * @param {Database} db Database.
 * @param {string} page Page, as {@link validateCmsPage} returned it.
 * @param {object} options Options.
 * @param {string} options.actorId ID of the admin making the change.
 * @returns {Promise<string[] | null>} Pages, or `null` if it was recorded already.
 */
export const recordCmsPage = async (db, page, { actorId }) => {
  const pages = await getCmsPages(db);

  if (pages.includes(page)) {
    return null;
  }

  const { origin } = new URL(page);

  const updated = [...pages.filter((other) => new URL(other).origin !== origin), page].slice(
    -MAX_CMS_PAGES,
  );

  await setSetting(db, CMS_PAGES_SETTING, updated, { actorId });

  return updated;
};

/**
 * Get the page a URL names, as an origin and a path, with a trailing `index.html` dropped, as a
 * directory and its index are the same page, which the CMS may be opened at either way.
 * @param {string} url URL.
 * @returns {string} Page, e.g. `https://example.com/admin/`.
 */
const getPageKey = (url) => {
  const { origin, pathname } = new URL(url);

  return `${origin}${pathname.replace(/\/index\.html$/, '/')}`;
};

/**
 * Check whether a sign-in may return to a URL: a recorded CMS page, without a fragment, whatever
 * the query, which the CMS uses to tell a link sent by email apart.
 * @param {string[]} pages Pages, as {@link getCmsPages} returned them.
 * @param {string} url URL.
 * @returns {boolean} Result.
 */
export const isCmsPage = (pages, url) => {
  const key = getPageKey(url);

  return !new URL(url).hash && pages.some((page) => getPageKey(page) === key);
};

/**
 * Check whether a link sent by email may lead to a CMS page on an origin.
 * @param {string[]} pages Pages, as {@link getCmsPages} returned them.
 * @param {string} origin Origin, e.g. `https://example.com`.
 * @returns {boolean} Result.
 */
export const hasCmsPageOn = (pages, origin) =>
  pages.some((page) => new URL(page).origin === origin);

/**
 * Email providers with an HTTP API, by ID, which an admin can send through instead of the
 * platform’s mailer, with an API key of their own.
 * @type {Record<string, HttpEmailProvider>}
 */
const HTTP_PROVIDERS = { resend, postmark };

/**
 * What sends email: `platform`, the platform’s own mailer, e.g. Cloudflare Email Service, or an
 * email provider’s HTTP API, e.g. `resend`.
 * @typedef {'platform' | 'resend' | 'postmark'} EmailProvider
 */

/**
 * Setting key of what sends email.
 */
const EMAIL_PROVIDER_SETTING = 'email_provider';

/**
 * Secret setting key of the email provider’s API key.
 */
const EMAIL_API_KEY_SETTING = 'email_api_key';

/**
 * Longest API key accepted, far longer than any provider’s.
 */
const MAX_API_KEY_LENGTH = 512;

/**
 * Get what sends email.
 * @param {Database} db Database.
 * @returns {Promise<EmailProvider>} Provider. `platform` by default.
 */
const getEmailProvider = async (db) => {
  const value = await getSetting(db, EMAIL_PROVIDER_SETTING);

  return typeof value === 'string' && Object.hasOwn(HTTP_PROVIDERS, value)
    ? /** @type {EmailProvider} */ (value)
    : 'platform';
};

/**
 * Check whether an API key is saved for the email provider, without decrypting it.
 * @param {Database} db Database.
 * @returns {Promise<boolean>} Result.
 */
const hasEmailApiKey = (db) => hasSecretSetting(db, EMAIL_API_KEY_SETTING);

/**
 * Check what sends email, as an admin sends it.
 * @param {unknown} value Value.
 * @returns {EmailProvider} Provider.
 * @throws {HttpError} If it’s invalid.
 */
const validateEmailProvider = (value) => {
  if (
    value !== 'platform' &&
    !(typeof value === 'string' && Object.hasOwn(HTTP_PROVIDERS, value))
  ) {
    throw new HttpError(
      400,
      'invalid_email_provider',
      `\`email_provider\` must be \`platform\` or one of ${Object.keys(HTTP_PROVIDERS)
        .map((id) => `\`${id}\``)
        .join(', ')}.`,
    );
  }

  return /** @type {EmailProvider} */ (value);
};

/**
 * Check the email provider’s API key, as an admin sends it.
 * @param {unknown} value Value: the key, or `null` to remove it.
 * @returns {string | null} Key, trimmed.
 * @throws {HttpError} If it’s invalid.
 */
const validateEmailApiKey = (value) => {
  if (value === null) {
    return null;
  }

  const key = typeof value === 'string' ? value.trim() : '';

  // A header value
  if (!key || key.length > MAX_API_KEY_LENGTH || hasControlCharacters(key)) {
    throw new HttpError(
      400,
      'invalid_email_api_key',
      `\`email_api_key\` must be a single line of up to ${MAX_API_KEY_LENGTH} characters.`,
    );
  }

  return key;
};

/**
 * A change to what sends email, as an admin sends it, checked.
 * @typedef {object} EmailProviderChange
 * @property {EmailProvider | undefined} provider Provider, if sent.
 * @property {string | null | undefined} apiKey API key, if sent: `null` removes it.
 * @property {EmailProvider} nextProvider Provider once the change is saved.
 * @property {boolean | undefined} hasApiKey Whether that provider has an API key then, or
 * `undefined` for the platform’s mailer, which needs none.
 */

/**
 * Check a change to what sends email, and the provider’s API key. A provider needs a key of its
 * own, which is only kept while it stays the same, and the platform’s mailer needs none.
 * @param {Database} db Database.
 * @param {Record<string, any>} body Request body, with `email_provider` and `email_api_key` if
 * they’re changed.
 * @returns {Promise<EmailProviderChange>} Checked change.
 * @throws {HttpError} If it’s invalid, or leaves a provider without a key.
 */
export const validateEmailProviderChange = async (db, body) => {
  const provider =
    'email_provider' in body ? validateEmailProvider(body.email_provider) : undefined;

  const apiKey = 'email_api_key' in body ? validateEmailApiKey(body.email_api_key) : undefined;
  const currentProvider = await getEmailProvider(db);
  const nextProvider = provider ?? currentProvider;

  if (nextProvider === 'platform') {
    if (apiKey) {
      throw new HttpError(
        400,
        'invalid_email_api_key',
        'An API key is only needed to send email through a provider.',
      );
    }

    return { provider, apiKey, nextProvider, hasApiKey: undefined };
  }

  const hasApiKey =
    apiKey !== undefined
      ? !!apiKey
      : nextProvider === currentProvider && (await hasEmailApiKey(db));

  if ((provider !== undefined || apiKey !== undefined) && !hasApiKey) {
    throw new HttpError(
      400,
      'email_api_key_required',
      'Sending email through a provider needs its API key.',
    );
  }

  return { provider, apiKey, nextProvider, hasApiKey };
};

/**
 * Set what sends email, and the provider’s API key. Going back to the platform’s mailer removes
 * the key, and another provider needs a key of its own.
 * @param {Database} db Database.
 * @param {DataKeys | undefined} keys Keys derived from the data key, needed to save a key.
 * @param {object} args Arguments.
 * @param {EmailProvider | undefined} args.provider Provider, or `undefined` to leave it.
 * @param {string | null | undefined} args.apiKey Key, `null` to remove it, or `undefined` to leave
 * it.
 * @param {object} options Options.
 * @param {string} options.actorId ID of the admin making the change.
 * @returns {Promise<void>}
 */
export const setEmailProvider = async (db, keys, { provider, apiKey }, { actorId }) => {
  if (provider) {
    await setSetting(db, EMAIL_PROVIDER_SETTING, provider, { actorId });
  }

  if (provider === 'platform' || apiKey === null) {
    await setSetting(db, EMAIL_API_KEY_SETTING, null, { actorId });
  } else if (apiKey && keys) {
    await setSecretSetting(db, keys, EMAIL_API_KEY_SETTING, apiKey, { actorId });
  }
};

/**
 * Check whether something can send email: the platform’s mailer, e.g. as the Cloudflare binding
 * is configured, or the email provider, with its API key.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {object} [options] Options.
 * @param {EmailProvider} [options.provider] Provider to check instead of the stored one, e.g. one
 * an admin is setting in the same request.
 * @param {boolean} [options.hasApiKey] Whether the provider has an API key, instead of whether one
 * is stored.
 * @returns {Promise<boolean>} Result.
 */
const isMailerAvailable = async (db, platform, env, { provider, hasApiKey } = {}) =>
  (provider ?? (await getEmailProvider(db))) === 'platform'
    ? (platform.mailer?.isAvailable(env) ?? false)
    : (hasApiKey ?? (await hasEmailApiKey(db)));

/**
 * Check whether email can be sent: something can send it, and an admin has set the sender.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {object} [options] Options.
 * @param {EmailSender | null} [options.sender] Sender to check instead of the stored one, e.g. one
 * an admin is setting in the same request, or `null` for none. Left `undefined`, the stored one.
 * @param {EmailProvider} [options.provider] Provider to check instead of the stored one.
 * @param {boolean} [options.hasApiKey] Whether the provider has an API key, instead of whether one
 * is stored.
 * @returns {Promise<boolean>} Result.
 */
export const isEmailAvailable = async (db, platform, env, { sender, provider, hasApiKey } = {}) =>
  (await isMailerAvailable(db, platform, env, { provider, hasApiKey })) &&
  !!(sender === undefined ? await getEmailSender(db) : sender);

/**
 * Get what sending email needs: something to send it, and a sender.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {() => Promise<DataKeys>} getKeys Function that gets the keys to decrypt the email
 * provider’s API key with, only called for a provider.
 * @returns {Promise<{ mailer: Mailer, sender: EmailSender } | null>} Mailer and sender, or `null`
 * if email can’t be sent.
 * @throws {Error} If the keys can’t be got, e.g. as the data key is locked.
 */
export const getEmailTransport = async (db, platform, env, getKeys) => {
  const sender = await getEmailSender(db);
  const provider = await getEmailProvider(db);

  if (!sender) {
    return null;
  }

  if (provider === 'platform') {
    const { mailer } = platform;

    return mailer?.isAvailable(env) ? { mailer, sender } : null;
  }

  const apiKey = (await hasEmailApiKey(db))
    ? await getSecretSetting(db, await getKeys(), EMAIL_API_KEY_SETTING)
    : undefined;

  if (!apiKey) {
    return null;
  }

  /** @type {Mailer} */
  const mailer = {
    /**
     * Check that the provider can send, which it can with its API key.
     * @returns {boolean} Result.
     */
    isAvailable: () => true,
    /**
     * Send an email through the provider’s API.
     * @param {any} _env Platform bindings, which the API doesn’t need.
     * @param {import('../types.js').OutgoingEmail} email Email.
     * @returns {Promise<void>}
     */
    send: (_env, email) => sendThroughProvider(HTTP_PROVIDERS[provider], apiKey, email),
  };

  return { mailer, sender };
};

export { EmailError };

/**
 * Get the code to log for an email that couldn’t be sent.
 * @param {unknown} error What sending threw.
 * @returns {string} The {@link EmailError}’s code, or `internal_error` for anything else.
 */
export const getEmailErrorCode = (error) =>
  error instanceof EmailError ? error.code : 'internal_error';

/**
 * Get whether email can be sent, and through what, for the settings.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @returns {Promise<{ available: boolean, sender: EmailSender | null, provider: EmailProvider,
 * providers: EmailProvider[], platform_available: boolean, api_key_set: boolean }>} Whether
 * something can send email, the sender, what sends it, the choices, whether the platform’s mailer
 * can, e.g. the Cloudflare binding is configured, and whether the provider’s API key is saved.
 */
export const getEmailStatus = async (db, platform, env) => {
  const [sender, provider, hasApiKey] = await Promise.all([
    getEmailSender(db),
    getEmailProvider(db),
    hasEmailApiKey(db),
  ]);

  return {
    available: await isMailerAvailable(db, platform, env, { provider, hasApiKey }),
    sender,
    provider,
    // The platform’s mailer only where there is one
    providers: [
      ...(platform.mailer ? ['platform'] : []),
      .../** @type {EmailProvider[]} */ (Object.keys(HTTP_PROVIDERS)),
    ],
    platform_available: platform.mailer?.isAvailable(env) ?? false,
    api_key_set: hasApiKey,
  };
};

/**
 * Send an email from the sender.
 * @param {{ mailer: Mailer, sender: EmailSender }} transport What {@link getEmailTransport}
 * returned.
 * @param {any} env Platform bindings.
 * @param {{ to: string, subject: string, text: string }} email Email.
 * @returns {Promise<void>}
 * @throws {EmailError} If it couldn’t be sent.
 */
export const sendEmail = async ({ mailer, sender }, env, email) => {
  await mailer.send(env, { from: sender, ...email });
};
