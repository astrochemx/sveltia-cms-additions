import { Hono } from 'hono';

import { getAdminSecretState, verifyAdminSecret } from './admin-secret.js';
import { countActiveAdmins } from './auth/users.js';
import {
  API_VERSION,
  KDF_VERSION,
  PACKAGE_NAME,
  PACKAGE_VERSION,
  PRODUCT_NAME,
} from './constants.js';
import { getDataKeyState } from './crypto/data-key.js';
import { getGitProvider, isProviderRouteAllowed } from './git-provider.js';
import { cors } from './http/cors.js';
import { getNotFoundError, useJsonErrors } from './http/errors.js';
import { HTML_PAGE_HEADERS, securityHeaders } from './http/security-headers.js';
import { registerAuditRoutes } from './routes/audit.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBuildRoutes } from './routes/builds.js';
import { registerCommentRoutes } from './routes/comments.js';
import { registerCredentialRoutes } from './routes/credentials.js';
import { registerEmailAuthRoutes, registerEmailCodeLimit } from './routes/email-auth.js';
import { registerLockRoutes } from './routes/locks.js';
import { registerProviderAuthRoutes } from './routes/provider-auth.js';
import { registerScheduleRoutes } from './routes/schedules.js';
import { registerSettingsRoutes } from './routes/settings.js';
import { registerSetupRoutes } from './routes/setup.js';
import { registerUserRoutes } from './routes/users.js';
import { getSiteId } from './settings.js';
import {
  EMAIL_SIGN_IN_METHOD,
  getSignInMethods,
  getSignInPage,
  isEmailSignInAvailable,
  isProviderSignInAvailable,
} from './sign-in.js';

/**
 * @import { AppEnv, Platform } from '../types.js';
 * @import { GitProvider } from './git-provider.js';
 */

/**
 * Escape a string for HTML text.
 * @param {string} str String.
 * @returns {string} Escaped string.
 */
const escapeHtml = (str) =>
  str.replace(/[&<>"']/g, (char) => `&#${/** @type {number} */ (char.codePointAt(0))};`);

/**
 * Create the platform-agnostic app.
 * @param {Platform} platform Platform services.
 * @param {object} options Options.
 * @param {GitProvider[]} options.gitProviders Git providers the deployment supports, the default
 * first. The site uses one of them.
 * @returns {Hono<AppEnv>} App.
 */
export const createApp = (platform, { gitProviders }) => {
  /** @type {Hono<AppEnv>} */
  const app = new Hono();

  // Errors become JSON responses. They still pass back through the CORS middleware, so the CMS can
  // read them
  useJsonErrors(app);

  // First, so every response gets them, errors and refused origins included
  app.use(securityHeaders());

  // Make the database available and up to date before anything else
  app.use(async (c, next) => {
    const { db, authDatabase } = await platform.resolveTenant(c.env);

    c.set('db', db);
    c.set('authDatabase', authDatabase);
    c.set('gitProvider', await getGitProvider(db, gitProviders));
    await next();
  });

  app.use(cors());

  app.get('/', (c) =>
    c.html(
      `<!doctype html><html lang="en"><head><meta charset="utf-8">` +
        `<title>${PRODUCT_NAME}</title></head><body>` +
        `<h1>${PRODUCT_NAME}</h1><p>Version ${escapeHtml(PACKAGE_VERSION)}</p>` +
        '<p>This service works together with Sveltia CMS. ' +
        'To set it up, sign in to your CMS and choose <em>Use admin secret</em>.</p>' +
        '</body></html>',
      200,
      HTML_PAGE_HEADERS,
    ),
  );

  // What the CMS needs before sign-in, for any caller; the setup state only for whoever holds the
  // admin secret
  app.get('/version', async (c) => {
    // Without credentials, it’s not an attempt at the secret, so nothing is counted
    const withSetup = c.req.header('authorization') !== undefined;

    if (withSetup) {
      await verifyAdminSecret(c, platform);
    }

    const db = c.get('db');
    const provider = c.get('gitProvider');
    const methods = await getSignInMethods(db, provider);

    const emailAvailable =
      methods[EMAIL_SIGN_IN_METHOD] &&
      (await isEmailSignInAvailable(db, platform, c.env, { origin: c.req.header('origin') }));

    // Creates the data key on first use, whoever asks, unless the secret is weak
    const dataKeyStatus = (await getDataKeyState(db, c.env.ADMIN_SECRET)).status;
    const repository = withSetup ? await provider.getRepository(db) : undefined;

    return c.json({
      name: PRODUCT_NAME,
      package: PACKAGE_NAME,
      version: PACKAGE_VERSION,
      api: API_VERSION,
      platform: platform.name,
      git_host: provider.id,
      site_id: await getSiteId(db),
      kdf: KDF_VERSION,
      // The provider needs to be set up, and able to sign people in, as well as turned on, and
      // the email link needs email sending and a sender. Both need a CMS page on the origin asking,
      // which the sign-in returns to
      sign_in_methods: [
        'password',
        ...(methods[provider.id] &&
        (await isProviderSignInAvailable(db, provider, { origin: c.req.header('origin') }))
          ? [provider.id]
          : []),
        ...(emailAvailable ? [EMAIL_SIGN_IN_METHOD] : []),
      ],
      // The email one only while the email link works, so the page always offers a way in
      sign_in_page: emailAvailable ? await getSignInPage(db) : 'default',
      features: ['users', 'locks', 'comments', 'credentials', 'schedules', 'builds'],
      // How the CMS learns about changes: over a connection, or by polling
      realtime: platform.realtime?.kind ?? 'none',
      ...(withSetup && {
        setup: {
          admin_secret: getAdminSecretState(c.env.ADMIN_SECRET),
          data_key: dataKeyStatus,
          admin: (await countActiveAdmins(db)) > 0,
          // Named after GitHub, which the CMS knows, but true once any provider is set up
          github_app: !!repository,
          // The same, under a name that fits every provider
          git_connection: !!repository,
        },
      }),
    });
  });

  // Before the core’s own, so their middleware, e.g. on `/v1/settings/*`, doesn’t apply to the
  // providers’ routes, which bring their own. Each provider’s only answer while it may be used
  gitProviders.forEach((provider) => {
    /** @type {['setup' | 'settings', string][]} */
    const prefixes = [
      ['setup', `/v1/setup/${provider.id}`],
      ['settings', `/v1/settings/${provider.id}`],
    ];

    prefixes.forEach(([kind, prefix]) => {
      // Hono matches the prefix itself too
      app.use(`${prefix}/*`, async (c, next) => {
        if (!(await isProviderRouteAllowed(c.get('db'), provider, c.get('gitProvider'), kind))) {
          throw getNotFoundError();
        }

        await next();
      });
    });

    provider.registerRoutes(app, platform);
  });
  registerSetupRoutes(app, platform);
  // Before the token endpoint it wraps
  registerEmailCodeLimit(app, platform);
  registerAuthRoutes(app, platform);
  registerUserRoutes(app, platform);
  registerAuditRoutes(app, platform);
  registerLockRoutes(app, platform);
  registerProviderAuthRoutes(app, platform);
  registerEmailAuthRoutes(app, platform);
  registerCommentRoutes(app, platform);
  registerCredentialRoutes(app, platform);
  registerScheduleRoutes(app, platform);
  registerBuildRoutes(app, platform);
  registerSettingsRoutes(app, platform);

  return app;
};
