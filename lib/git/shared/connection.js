import { verifyAdminSecret } from '../../core/admin-secret.js';
import { logAudit } from '../../core/audit.js';
import { requireDataKeys } from '../../core/auth/index.js';
import { requireSession } from '../../core/auth/session.js';
import { setGitProvider } from '../../core/git-provider.js';
import { leaveInstance, revokeGitTokensForRequest } from '../../core/git-tokens.js';
import { readJson } from '../../core/http/body.js';
import { HttpError } from '../../core/http/errors.js';
import { deleteSettings } from '../../core/store/settings.js';

/**
 * What the providers whose connection an admin enters, i.e. GitLab, Gitea and Forgejo, share: the
 * instance URL, the OAuth application, the connection’s status and the routes that set it up.
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Database, DataKeys, Platform } from '../../types.js';
 * @import { GitProvider } from '../../core/git-provider.js';
 */

/**
 * An OAuth application as an admin sent it: `undefined` keeps the current one, `null` removes it.
 * @typedef {{ clientId: string, clientSecret: string } | null | undefined} SentOAuthApplication
 */

/**
 * Host names that only mean something on a local network: names under a domain reserved for one,
 * with or without the root’s trailing dot. `localhost` itself isn’t one of them, as the live test
 * scripts connect to an instance there.
 */
const LOCAL_NAME_REGEX = /\.(?:localhost|local|internal|home\.arpa)\.?$|^localhost\.$/;

/**
 * Check whether a URL’s host is an IP address or a local network name. The URL parser has already
 * turned every form of an IPv4 address, e.g. `2130706433` or `0x7f.1`, into a dotted quad, and put
 * an IPv6 address in brackets.
 * @param {string} hostname Host name, as `URL` gives it.
 * @returns {boolean} Result.
 */
const isRefusedHost = (hostname) =>
  hostname.startsWith('[') ||
  /^\d+\.\d+\.\d+\.\d+$/.test(hostname) ||
  LOCAL_NAME_REGEX.test(hostname);

/**
 * Normalize the URL of an instance an admin entered: HTTPS only, without a query, a hash or a
 * trailing slash. A path is kept, for an instance served under one. The host has to be a public
 * domain name, or `localhost`.
 * @param {unknown} value Value.
 * @param {object} options Options.
 * @param {string} options.label What the URL is of, for the error message, e.g. `GitLab`.
 * @param {string} [options.defaultUrl] URL used when none is given, e.g. GitLab.com’s.
 * @returns {string} URL.
 * @throws {HttpError} If it’s not a valid HTTPS URL, or its host is an IP address or a local name.
 */
export const normalizeInstanceUrl = (value, { label, defaultUrl }) => {
  if (defaultUrl && (value === undefined || value === '')) {
    return defaultUrl;
  }

  const url = typeof value === 'string' && URL.canParse(value) ? new URL(value) : null;

  if (!url || url.protocol !== 'https:' || url.username || url.password) {
    throw new HttpError(400, 'invalid_url', `The URL of ${label} must start with \`https://\`.`);
  }

  if (isRefusedHost(url.hostname)) {
    throw new HttpError(
      400,
      'invalid_url',
      `The URL of ${label} must use a public domain name, not an IP address or a local network name.`,
    );
  }

  return `${url.origin}${url.pathname}`.replace(/\/+$/, '');
};

/**
 * A repository, as `owner/name`.
 */
export const REPOSITORY_REGEX = /^([\w.-]+)\/([\w.-]+)$/;

/**
 * Check that a path names a repository or a project, with no `.` or `..` part.
 * @param {unknown} value Value.
 * @param {RegExp} regex What the path looks like, e.g. `owner/name`.
 * @param {string} message Error message.
 * @returns {string} Path.
 * @throws {HttpError} If it doesn’t.
 */
export const readRepositoryPath = (value, regex, message) => {
  if (
    typeof value !== 'string' ||
    !regex.test(value) ||
    value.split('/').some((part) => /^\.+$/.test(part))
  ) {
    throw new HttpError(400, 'invalid_repository', message);
  }

  return value;
};

/**
 * Read the OAuth application an admin sent.
 * @param {any} oauth `oauth` of the request body: an object with `client_id` and `client_secret`,
 * `null` to remove the application, or `undefined` to keep it.
 * @returns {SentOAuthApplication} Application.
 * @throws {HttpError} If it’s incomplete.
 */
export const readOAuthApplication = (oauth) => {
  if (oauth == null) {
    return oauth;
  }

  if (
    typeof oauth.client_id !== 'string' ||
    !oauth.client_id ||
    typeof oauth.client_secret !== 'string' ||
    !oauth.client_secret
  ) {
    throw new HttpError(400, 'invalid_body', 'The OAuth application needs an ID and a secret.');
  }

  return { clientId: oauth.client_id, clientSecret: oauth.client_secret };
};

/**
 * Add the OAuth application to a connection an admin sent. The current one stays unless it’s
 * replaced, or removed with `null`, as an admin can’t read its secret back to send it again. It
 * doesn’t follow the connection to another instance, whose admin would get its secret.
 * @template {{ url: string }} T
 * @param {T} connection Connection, without its OAuth application.
 * @param {SentOAuthApplication} oauth Application, as the admin sent it.
 * @param {{ url: string, clientId: string | null, clientSecret: string | null } | null}
 * previous Current connection, if there is one.
 * @returns {T & { clientId: string | null, clientSecret: string | null }} Connection.
 */
export const withOAuthApplication = (connection, oauth, previous) =>
  oauth === undefined && previous && previous.url === connection.url
    ? { ...connection, clientId: previous.clientId, clientSecret: previous.clientSecret }
    : {
        ...connection,
        clientId: oauth?.clientId ?? null,
        clientSecret: oauth?.clientSecret ?? null,
      };

/**
 * Finish saving a connection: forget a removed OAuth application’s secret, make the provider the
 * site’s, wake the jobs up when the provider’s next one is due, and log it.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {object} args Arguments.
 * @param {GitProvider} args.provider Provider.
 * @param {string | null} args.clientId OAuth application of the connection, if any.
 * @param {string} args.clientSecretSetting Setting key of the application’s secret.
 * @param {number | null} args.jobsAt When the jobs are next due, as scheduled by the provider.
 * @param {string | null} args.actorId Admin, if one is signed in.
 * @param {Record<string, any>} args.meta What the audit log records, e.g. the instance URL.
 * @returns {Promise<void>}
 */
const finishConnection = async (
  c,
  platform,
  { provider, clientId, clientSecretSetting, jobsAt, actorId, meta },
) => {
  const db = c.get('db');

  if (!clientId) {
    await deleteSettings(db, [clientSecretSetting]);
  }

  await setGitProvider(db, provider.id);

  if (jobsAt !== null) {
    await platform.scheduler.wakeAt(c.env, jobsAt);
  }

  await logAudit(db, { action: `${provider.id}.connect`, actorId, meta });
};

/**
 * Get a connection’s status for admins, checked with the provider.
 * @template {Record<string, any>} Config
 * @param {object} args Arguments.
 * @param {Record<string, any>} args.summary What admins see of the connection without its secrets.
 * @param {() => Promise<Config | null>} args.loadConfig Get the connection with its secrets, or
 * `null` if they can’t be decrypted.
 * @param {(config: Config) => Promise<Record<string, any>>} args.check Check the connection with
 * the provider, returning what to add to the status. It throws an `HttpError` if the credentials
 * are refused, and a `ProviderError` if the provider can’t be reached.
 * @returns {Promise<Record<string, any>>} Status.
 */
export const getConnectionStatus = async ({ summary, loadConfig, check }) => {
  const config = await loadConfig();

  if (!config) {
    return { status: 'credentials_missing', ...summary };
  }

  try {
    return { status: 'ok', ...summary, ...(await check(config)) };
  } catch (error) {
    // A refusal is the admin’s to fix; anything else, e.g. an outage, isn’t
    if (error instanceof HttpError && !('providerStatus' in error)) {
      // A provider can tell more, e.g. which of the tokens GitLab rejects
      const { statusDetails } = /** @type {{ statusDetails?: Record<string, any> }} */ (error);

      return { status: 'credentials_rejected', reason: error.code, ...summary, ...statusDetails };
    }

    return { status: 'unreachable', ...summary };
  }
};

/**
 * A connection an admin entered: the instance, and the OAuth application people sign in with.
 * @typedef {{ url: string, clientId: string | null, clientSecret: string | null }}
 * ConnectionConfig
 */

/**
 * What a provider whose connection an admin enters gives {@link registerConnectionRoutes}, for the
 * steps where providers differ.
 * @template {Record<string, any>} Info
 * @template {Info & ConnectionConfig} Config
 * @template {Omit<Config, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }} Sent
 * @typedef {object} ConnectionAdapter
 * @property {GitProvider} provider Provider.
 * @property {(db: Database) => Promise<Info | undefined>} getConnectionInfo Get the connection,
 * without its secrets, if it’s set up.
 * @property {(db: Database, keys: DataKeys) => Promise<Config | null>} getConnectionConfig Get the
 * connection with its secrets, or `null` if they can’t be decrypted.
 * @property {(db: Database, keys: DataKeys, config: Config, options: { actorId: string | null })
 * => Promise<void>} saveConnection Save the connection and its secrets.
 * @property {string} clientSecretSetting Setting key of the OAuth application’s secret.
 * @property {(info: Info) => Record<string, any>} summarizeConnection Get what admins see of the
 * connection without its secrets, with its `repository`.
 * @property {(body: Record<string, any>) => Promise<Sent>} readConnection Check what an admin sent,
 * with the provider.
 * @property {(config: Config, info: Info) => Promise<Record<string, any>>} checkConnection Check
 * the connection with the provider, returning what to add to its status; see
 * {@link getConnectionStatus}.
 * @property {boolean} revokeOwnTokens Whether the tokens the provider handed out so far are revoked
 * when the connection is replaced. Those of another provider, e.g. GitHub’s, always are.
 * @property {(c: Context<AppEnv>, args: { previous: Config | null, config: Config }) =>
 * Promise<void>} [checkReplacement] Check that the connection can replace the previous one, once
 * the tokens are revoked, throwing an `HttpError` if it can’t.
 * @property {(db: Database, config: Config) => Promise<number | null>} scheduleJobs Schedule the
 * provider’s jobs for the saved connection, returning when they’re next due.
 */

/**
 * Save a connection an admin sent: revoke the tokens handed out so far, let go of the previous
 * instance if the connection moves to another one, save it, and finish; see
 * {@link finishConnection}.
 * @template {Record<string, any>} Info
 * @template {Info & ConnectionConfig} Config
 * @template {Omit<Config, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }} Sent
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {ConnectionAdapter<Info, Config, Sent>} adapter Provider’s adapter.
 * @param {Sent} sent Connection, as the admin sent it.
 * @param {string | null} actorId Admin, if one is signed in.
 * @returns {Promise<void>}
 */
const applyConnection = async (c, platform, adapter, sent, actorId) => {
  const { provider } = adapter;
  const db = c.get('db');
  const keys = await requireDataKeys(c);
  const previous = await adapter.getConnectionConfig(db, keys);
  const { oauth, ...connection } = sent;
  const config = /** @type {Config} */ (withOAuthApplication(connection, oauth, previous));

  if (adapter.revokeOwnTokens || c.get('gitProvider').id !== provider.id) {
    try {
      await revokeGitTokensForRequest(c, platform, keys, { everyone: true });
    } catch {
      // Left to the retries
    }
  }

  await adapter.checkReplacement?.(c, { previous, config });

  // The users’ own tokens and the OAuth application belong to the instance they came from
  if (previous && previous.url !== config.url) {
    await leaveInstance(db, keys, provider);
  }

  await adapter.saveConnection(db, keys, config, { actorId });

  await finishConnection(c, platform, {
    provider,
    clientId: config.clientId,
    clientSecretSetting: adapter.clientSecretSetting,
    jobsAt: await adapter.scheduleJobs(db, config),
    actorId,
    meta: { url: config.url, repository: adapter.summarizeConnection(config).repository },
  });
};

/**
 * Get a connection’s status for admins, checked with the provider.
 * @template {Record<string, any>} Info
 * @template {Info & ConnectionConfig} Config
 * @template {Omit<Config, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }} Sent
 * @param {Context<AppEnv>} c Hono context.
 * @param {ConnectionAdapter<Info, Config, Sent>} adapter Provider’s adapter.
 * @returns {Promise<Record<string, any>>} Status.
 */
const getStatus = async (c, adapter) => {
  const db = c.get('db');
  const info = await adapter.getConnectionInfo(db);

  if (!info) {
    return { status: 'not_connected' };
  }

  return getConnectionStatus({
    summary: adapter.summarizeConnection(info),
    /**
     * Get the connection with its secrets.
     * @returns {Promise<Config | null>} Connection.
     */
    loadConfig: async () => adapter.getConnectionConfig(db, await requireDataKeys(c)),
    /**
     * Check the connection with the provider.
     * @param {Config} config Connection.
     * @returns {Promise<Record<string, any>>} What to add to the status.
     */
    check: (config) => adapter.checkConnection(config, info),
  });
};

/**
 * Register the routes that connect the service to a provider and show the connection to admins,
 * `/v1/setup/{id}` and `/v1/settings/{id}`. They’re registered before the core’s, so the core’s
 * `/v1/settings/*` middleware doesn’t run on top of their own.
 * @template {Record<string, any>} Info
 * @template {Info & ConnectionConfig} Config
 * @template {Omit<Config, 'clientId' | 'clientSecret'> & { oauth: SentOAuthApplication }} Sent
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 * @param {ConnectionAdapter<Info, Config, Sent>} adapter Provider’s adapter.
 * @returns {void}
 */
export const registerConnectionRoutes = (app, platform, adapter) => {
  const { id, label } = adapter.provider;
  const requireAdmin = requireSession(platform, { role: 'admin' });

  // Connect the service with the admin secret, from the setup wizard
  app.post(`/v1/setup/${id}`, async (c) => {
    await verifyAdminSecret(c, platform);

    const body = await readJson(c);

    if ((await adapter.getConnectionInfo(c.get('db'))) && body.replace !== true) {
      throw new HttpError(
        409,
        'provider_connection_exists',
        `The service is already connected to ${label}. Send \`replace: true\` to connect it again.`,
      );
    }

    await applyConnection(c, platform, adapter, await adapter.readConnection(body), null);

    return c.json(await getStatus(c, adapter));
  });

  // The connection, checked with the provider
  app.get(`/v1/settings/${id}`, requireAdmin, async (c) => c.json(await getStatus(c, adapter)));

  // Replace the connection, e.g. with new credentials
  app.put(`/v1/settings/${id}`, requireAdmin, async (c) => {
    const sent = await adapter.readConnection(await readJson(c));

    await applyConnection(c, platform, adapter, sent, c.get('user').id);

    return c.json(await getStatus(c, adapter));
  });
};
