import { DurableObject } from 'cloudflare:workers';
import { Kysely } from 'kysely';

import { LATEST_SCHEMA_VERSION, migrations } from '../../../migrations/index.js';
import { createApp } from '../../core/app.js';
import { createSchemaGate } from '../../core/db/migrate.js';
import { getGitProvider } from '../../core/git-provider.js';
import { scheduleTokenRevocation } from '../../core/git-tokens.js';
import { errorResponse } from '../../core/http/errors.js';
import { runDueJobs } from '../../core/jobs.js';
import { createTaskRunner } from '../../core/tasks.js';
import { forgejo, gitea } from '../../git/gitea/index.js';
import { github } from '../../git/github/index.js';
import { gitlab } from '../../git/gitlab/index.js';
import { createPlatformBase } from '../platform-base.js';

import { createSqlStorageDialect } from './kysely-dialect.js';
import { createLockSockets } from './lock-sockets.js';
import { mailer } from './mailer.js';
import {
  consumeRateLimit,
  createRateLimits,
  createRateLimitTable,
  refundRateLimit,
  UNKNOWN_TENANT_HEADER,
} from './rate-limits.js';
import {
  addTenant,
  hasTenant as isTenantListed,
  listTenants,
  removeTenant,
  updateTenant,
} from './registry.js';
import { createSqlStorageRunner } from './sql-runner.js';
import { BASE_URL_HEADER, DEFAULT_TENANT, TENANT_HEADER } from './tenants.js';

/**
 * @import { Hono } from 'hono';
 * @import { Tenant } from './registry.js';
 * @import { AppEnv, Database, Platform, RateLimitResult } from '../../types.js';
 * @import { SqlRunner, TenantContext } from '../../types.js';
 */

/**
 * Storage key of a retry of the token revocations, from before the jobs moved to the tenant’s
 * database, which the alarm moves there.
 */
const LEGACY_REVOCATION_AT_KEY = 'revocationAt';

/**
 * Git providers the Worker supports, the default first.
 */
const GIT_PROVIDERS = [github, gitea, forgejo, gitlab];

/**
 * Storage key of the tenant an instance holds, once it has been created.
 */
const TENANT_KEY = 'tenant';

/**
 * The one Durable Object class of the Worker. Keeping a single class means a new feature never
 * needs a class migration in the deployed `wrangler.jsonc`.
 *
 * Instances:
 * - `tenant:<ID>`: everything a tenant has. Its SQLite storage is the tenant’s database, so tenants
 * can never see each other’s data. It runs the app for the tenant’s requests, keeps a WebSocket per
 * CMS tab that can hibernate for the live updates, counts the tenant’s rate limits, and runs the
 * core’s background jobs (`core/jobs.js`) on its alarm. It’s the Cloudflare implementation of the
 * `Platform` interfaces in `lib/types.js`;
 * - `registry`: the list of tenants, and the rate limits shared by every tenant.
 */
export class AdditionsDurableObject extends DurableObject {
  /** Database over the instance’s SQLite storage. */
  db;

  /** The same storage, as Better Auth takes it. */
  authDatabase;

  /** The same storage, for SQL written for SQLite: the migrations and the tests. */
  sqlRunner;

  /** @type {Hono<AppEnv> | undefined} */
  #app;

  /**
   * Migrates the tenant’s database before its first use in this instance.
   */
  #schema = createSchemaGate(() => this.sqlRunner, migrations, LATEST_SCHEMA_VERSION);

  /**
   * Tasks of the instance: those shared by concurrent requests, which every request of the tenant
   * runs in this instance, and those run in the background, e.g. sending an email, which the
   * instance stays alive for.
   */
  #tasks = createTaskRunner({
    /**
     * Keep the instance alive until a task run in the background finishes.
     * @param {Promise<void>} running Task.
     */
    keepAlive: (running) => {
      this.ctx.waitUntil(running);
    },
  });

  /** Whether the tables the instance keeps for itself exist. */
  #localTablesReady = false;

  /** The tenant’s lock connections, one for each CMS tab. */
  #sockets = createLockSockets({
    ctx: this.ctx,
    /**
     * Get the tenant’s database.
     * @returns {Database} Database.
     */
    getDb: () => this.db,
    /**
     * Make sure the alarm goes off by the given time.
     * @param {number} at Time.
     * @returns {Promise<void>}
     */
    wakeAt: (at) => this.#wakeAt(at),
    /**
     * Make sure the tenant still exists and its database is migrated.
     * @returns {Promise<boolean>} Whether the tenant exists.
     */
    prepareStorage: () => this.#prepareStorage(),
  });

  /**
   * Create an instance.
   * @param {DurableObjectState} ctx State.
   * @param {Record<string, any>} env Bindings.
   */
  constructor(ctx, env) {
    super(ctx, env);
    this.#openStorage();
  }

  /**
   * Open the instance’s SQLite storage: for the core, for Better Auth and for SQL written for
   * SQLite. New database objects leave behind every cache kept by database.
   */
  #openStorage() {
    const { storage } = this.ctx;

    /** @type {Database} */
    this.db = new Kysely({ dialect: createSqlStorageDialect(storage.sql) });
    /** @type {SqlRunner} */
    this.sqlRunner = createSqlStorageRunner(storage);
    this.authDatabase = {
      dialect: createSqlStorageDialect(storage.sql),
      type: 'sqlite',
      transaction: false,
    };
  }

  /**
   * Check whether this instance holds a tenant that has been created, and not deleted since.
   * @returns {Promise<boolean>} Result.
   */
  async #tenantExists() {
    return !!(await this.ctx.storage.get(TENANT_KEY));
  }

  /**
   * Create the table every instance keeps for itself, rather than in the tenant’s database: the
   * rate limits.
   */
  #createLocalTables() {
    if (this.#localTablesReady) {
      return;
    }

    this.#localTablesReady = true;
    createRateLimitTable(this.ctx.storage.sql);
  }

  /**
   * Apply the tenant’s pending migrations, once per instance. The registry never needs them.
   * @returns {Promise<void>}
   */
  ensureSchema() {
    return this.#schema.ensure();
  }

  /**
   * Wait for the tasks run in the background, including those they start, e.g. so a test can check
   * what they did.
   * @returns {Promise<void>}
   */
  waitForBackgroundTasks() {
    return this.#tasks.settle();
  }

  /**
   * Get the platform services the app uses, all backed by this instance.
   * @returns {Platform} Platform.
   */
  #createPlatform() {
    return {
      name: 'cloudflare',
      /**
       * Get the URL the tenant is reached at, which the Worker has set.
       * @param {Request} request Request.
       * @returns {string} URL.
       */
      getBaseURL: (request) => request.headers.get(BASE_URL_HEADER) ?? new URL(request.url).origin,
      ...createPlatformBase({
        /**
         * Migrate the tenant’s database before its first use in this instance.
         * @returns {Promise<void>}
         */
        ensureSchema: () => this.ensureSchema(),
        /**
         * Get the tenant this instance holds, whose database objects change when it’s deleted.
         * @returns {TenantContext} Tenant.
         */
        getTenant: () => ({ db: this.db, authDatabase: this.authDatabase }),
        tasks: this.#tasks,
      }),
      // Those shared by every tenant are counted in the registry
      rateLimits: createRateLimits({
        /**
         * Count a request against a rate limit of the tenant.
         * @param {string} key Counter key.
         * @param {number} limit Requests allowed per window.
         * @param {number} windowSeconds Window length.
         * @returns {RateLimitResult} Result.
         */
        consume: (key, limit, windowSeconds) => this.consumeRateLimit(key, limit, windowSeconds),
        /**
         * Take back a counted request.
         * @param {string} key Counter key.
         */
        refund: (key) => {
          this.refundRateLimit(key);
        },
      }),
      scheduler: {
        /**
         * Set the alarm to go off by the given time.
         * @param {Record<string, any>} _env Bindings.
         * @param {number} at Time.
         * @returns {Promise<void>}
         */
        wakeAt: (_env, at) => this.#wakeAt(at),
      },
      realtime: {
        kind: 'websocket',
        /**
         * Open a tab’s connection.
         * @param {Record<string, any>} _env Bindings.
         * @param {Request} request WebSocket upgrade request.
         * @returns {Promise<Response>} Response.
         */
        connect: (_env, request) => this.#sockets.accept(request),
        /**
         * Send a message to every open tab of the tenant.
         * @param {Record<string, any>} _env Bindings.
         * @param {Record<string, any>} message Message.
         * @returns {Promise<void>}
         */
        broadcast: async (_env, message) => this.broadcast(message),
        /**
         * Close a user’s connections.
         * @param {Record<string, any>} _env Bindings.
         * @param {string} userId User ID.
         * @returns {Promise<void>}
         */
        disconnectUser: (_env, userId) => this.disconnectUser(userId),
        /**
         * Close the connections of a session.
         * @param {Record<string, any>} _env Bindings.
         * @param {string} sessionId Session ID.
         * @returns {Promise<void>}
         */
        disconnectSession: (_env, sessionId) => this.disconnectSession(sessionId),
      },
      mailer,
    };
  }

  /**
   * Answer a request for the tenant, which the Worker has routed here.
   * @param {Request} request Request, with the tenant and its URL in headers set by the Worker.
   * @returns {Promise<Response>} Response.
   */
  async fetch(request) {
    const tenant = request.headers.get(TENANT_HEADER);

    if (!tenant) {
      return errorResponse(400, 'tenant_missing', 'The request names no tenant.');
    }

    if (!(await this.#tenantExists())) {
      // The default tenant exists without being created; any other is created by the operator
      if (tenant !== DEFAULT_TENANT) {
        // The Worker answers instead, counting the lookup
        return errorResponse(404, 'tenant_not_found', 'There is no such site.', {
          [UNKNOWN_TENANT_HEADER]: '1',
        });
      }

      await this.ctx.storage.put(TENANT_KEY, { id: tenant, name: '' });
    }

    // Only now, so a request for a tenant that doesn’t exist leaves nothing behind
    this.#createLocalTables();
    this.#app ??= createApp(this.#createPlatform(), { gitProviders: GIT_PROVIDERS });

    return this.#app.fetch(request, this.env);
  }

  /**
   * Create the tenant this instance holds, so the Worker routes its requests here, unless it has
   * been created already, e.g. by a concurrent request.
   * @param {Tenant} tenant Tenant.
   * @returns {Promise<Tenant>} The tenant as created, which is another one if it existed already.
   */
  async createTenant(tenant) {
    const existing = /** @type {Tenant | undefined} */ (await this.ctx.storage.get(TENANT_KEY));

    if (existing) {
      return existing;
    }

    await this.ctx.storage.put(TENANT_KEY, tenant);

    return tenant;
  }

  /**
   * Check whether this instance holds a tenant that has been created.
   * @returns {Promise<boolean>} Result.
   */
  hasTenant() {
    return this.#tenantExists();
  }

  /**
   * Delete the tenant this instance holds, with all its data, and close its connections.
   * @returns {Promise<void>}
   */
  async deleteTenant() {
    this.ctx.getWebSockets().forEach((ws) => ws.close(1001, 'Site deleted'));
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // The instance may live on, and serve a tenant created again with the same ID. New database
    // objects leave every cache of the deleted tenant behind, as the caches are kept by database
    this.#openStorage();
    this.#app = undefined;
    this.#schema.reset();
    this.#localTablesReady = false;
  }

  /**
   * List the tenants, as the registry.
   * @returns {Tenant[]} Tenants, by ID.
   */
  listTenants() {
    return listTenants(this.ctx.storage.sql);
  }

  /**
   * Check whether the registry lists a tenant.
   * @param {string} id Tenant ID.
   * @returns {boolean} Result.
   */
  listsTenant(id) {
    return isTenantListed(this.ctx.storage.sql, id);
  }

  /**
   * Add a tenant to the registry.
   * @param {Tenant} tenant Tenant.
   * @returns {boolean} Whether it was added, rather than already there.
   */
  addTenant(tenant) {
    return addTenant(this.ctx.storage.sql, tenant);
  }

  /**
   * Replace a tenant’s details in the registry.
   * @param {Tenant} tenant Tenant.
   */
  updateTenant(tenant) {
    updateTenant(this.ctx.storage.sql, tenant);
  }

  /**
   * Remove a tenant from the registry.
   * @param {string} id Tenant ID.
   * @returns {boolean} Whether it was there.
   */
  removeTenant(id) {
    return removeTenant(this.ctx.storage.sql, id);
  }

  /**
   * Send a message to every lock connection.
   * @param {Record<string, any>} message Message.
   * @returns {Promise<void>}
   */
  broadcast(message) {
    return this.#sockets.broadcast(message);
  }

  /**
   * Close a user’s lock connections, e.g. once they’re disabled, signed out everywhere or given
   * another role.
   * @param {string} userId User ID.
   * @returns {Promise<void>}
   */
  disconnectUser(userId) {
    return this.#sockets.disconnectUser(userId);
  }

  /**
   * Close the lock connections opened with a session, e.g. once it’s signed out.
   * @param {string} sessionId Session ID.
   * @returns {Promise<void>}
   */
  disconnectSession(sessionId) {
    return this.#sockets.disconnectSession(sessionId);
  }

  /**
   * Handle a message from a lock connection.
   * @param {WebSocket} ws Connection.
   * @param {string | ArrayBuffer} data Message.
   * @returns {Promise<void>}
   */
  webSocketMessage(ws, data) {
    return this.#sockets.handleMessage(ws, data);
  }

  /**
   * Keep the locks of a closed connection for a grace period, so a reload doesn’t lose them, but
   * tell everyone at once that its entries are no longer open there.
   * @param {WebSocket} ws Connection.
   * @returns {Promise<void>}
   */
  webSocketClose(ws) {
    return this.#sockets.handleClose(ws);
  }

  /**
   * Treat a failed connection like a closed one.
   * @param {WebSocket} ws Connection.
   * @returns {Promise<void>}
   */
  webSocketError(ws) {
    return this.webSocketClose(ws);
  }

  /**
   * Make sure the alarm goes off by the given time. The background jobs share the one alarm, which
   * runs whatever is due and sets itself for the next job.
   * @param {number} at Time.
   * @returns {Promise<void>}
   */
  async #wakeAt(at) {
    // A request still running for a tenant deleted meanwhile mustn’t bring its storage back
    if (!(await this.#tenantExists())) {
      return;
    }

    const current = await this.ctx.storage.getAlarm();

    if (current === null || current > at) {
      await this.ctx.storage.setAlarm(at);
    }
  }

  /**
   * Make sure the tenant still exists and its database is migrated, before an event that doesn’t
   * come through the app, e.g. a WebSocket message, uses it.
   * @returns {Promise<boolean>} Whether the tenant exists.
   */
  async #prepareStorage() {
    if (!(await this.#tenantExists())) {
      return false;
    }

    this.#createLocalTables();
    await this.ensureSchema();

    return true;
  }

  /**
   * Run the background jobs that are due, then set the alarm for the next one, if any.
   * @returns {Promise<void>}
   */
  async alarm() {
    // An alarm left by a tenant deleted meanwhile
    if (!(await this.#prepareStorage())) {
      return;
    }

    await this.#moveLegacyRevocation();

    const next = await runDueJobs({
      db: this.db,
      adminSecret: this.env.ADMIN_SECRET,
      gitProvider: await getGitProvider(this.db, GIT_PROVIDERS),
      liveConnections: this.#sockets.listConnections(),
      /**
       * Send a message to every open tab.
       * @param {Record<string, any>} message Message.
       * @returns {void}
       */
      broadcast: (message) => this.broadcast(message),
      // Emails the people whose scheduled publishes failed
      platform: this.#createPlatform(),
      env: this.env,
    });

    if (next !== null) {
      await this.#wakeAt(next);
    }
  }

  /**
   * Move a retry of the token revocations scheduled before the jobs moved to the tenant’s database.
   * @returns {Promise<void>}
   */
  async #moveLegacyRevocation() {
    if ((await this.ctx.storage.get(LEGACY_REVOCATION_AT_KEY)) === undefined) {
      return;
    }

    await scheduleTokenRevocation(this.db);
    await this.ctx.storage.delete([LEGACY_REVOCATION_AT_KEY, 'revocationAttempts']);
  }

  /**
   * Take back a request counted with {@link consumeRateLimit}, e.g. a successful attempt where only
   * failures should count.
   * @param {string} key Counter key.
   */
  refundRateLimit(key) {
    this.#createLocalTables();
    refundRateLimit(this.ctx.storage.sql, key);
  }

  /**
   * Count a request against a fixed-window rate limit.
   * @param {string} key Counter key.
   * @param {number} limit Requests allowed per window.
   * @param {number} windowSeconds Window length.
   * @returns {RateLimitResult} Result.
   */
  consumeRateLimit(key, limit, windowSeconds) {
    this.#createLocalTables();

    return consumeRateLimit(this.ctx.storage.sql, { key, limit, windowSeconds });
  }
}
