import { errorResponse } from '../../core/http/errors.js';
import {
  GRACE_PERIOD,
  handleLockMessage,
  isSessionActive,
  listEndedClients,
  listLocks,
  orphanDeadLocks,
  orphanLocks,
  redeemTicket,
} from '../../core/locks.js';
import { handlePresenceMessage, listPresence, listViewers } from '../../core/presence.js';

/**
 * The live updates of a tenant’s Durable Object instance: a WebSocket per CMS tab, which can
 * hibernate, through which the tab takes and releases entry locks and says which entries it has
 * open. Each connection’s client is kept in its attachment, so it survives hibernation.
 * @import { LockClient } from '../../core/locks.js';
 * @import { PresenceClient } from '../../core/presence.js';
 * @import { Database } from '../../types.js';
 */

/**
 * The client of a connection, as kept in its attachment.
 * @typedef {PresenceClient & { closed?: boolean, windowStart: number, messages: number }} SocketClient
 */

/**
 * Messages a lock connection may send per {@link MESSAGE_WINDOW}, beyond which it’s closed.
 */
const MESSAGE_LIMIT = 60;

/**
 * Window of the per-connection message limit.
 */
const MESSAGE_WINDOW = 10 * 1000;

/**
 * Close code for a connection that broke the rules, e.g. by sending too many messages.
 */
const POLICY_VIOLATION = 1008;

/**
 * Lock connections a user may keep open at once, one for each CMS tab.
 */
const MAX_CONNECTIONS_PER_USER = 10;

/**
 * Least time between two checks for connections whose session has ended, made before a broadcast.
 */
export const SWEEP_INTERVAL = 60 * 1000;

/**
 * Create the lock connections of an instance.
 * @param {object} args Arguments.
 * @param {DurableObjectState} args.ctx State of the instance.
 * @param {() => Database} args.getDb Function that gets the tenant’s database, which changes when
 * the tenant is deleted.
 * @param {(at: number) => Promise<void>} args.wakeAt Function that makes sure the alarm goes off by
 * the given time.
 * @param {() => Promise<boolean>} args.prepareStorage Function that makes sure the tenant still
 * exists and its database is migrated, and tells whether it exists.
 * @returns {{ accept: (request: Request) => Promise<Response>, broadcast: (message: Record<string,
 * any>) => Promise<void>, disconnectUser: (userId: string) => Promise<void>, disconnectSession: (sessionId:
 * string) => Promise<void>, listConnections: () => string[], handleMessage: (ws: WebSocket, data: string | ArrayBuffer) => Promise<void>,
 * handleClose: (ws: WebSocket) => Promise<void> }} Lock connections.
 */
export const createLockSockets = ({ ctx, getDb, wakeAt, prepareStorage }) => {
  /**
   * When the connections were last checked. It’s lost when the instance hibernates, so the first
   * broadcast after it wakes up checks them.
   */
  let lastSweep = 0;

  /**
   * Messages waiting for a check in progress, so they’re sent in order once it’s done.
   * @type {string[] | undefined}
   */
  let queue;

  /** The check in progress, which resolves once the waiting messages are sent. */
  let sweeping = Promise.resolve();

  /**
   * List the open connections with their clients.
   * @param {(client: SocketClient) => boolean} [filter] Function that tells which to list.
   * @returns {[WebSocket, SocketClient][]} Connections and their clients.
   */
  const sockets = (filter = () => true) =>
    ctx
      .getWebSockets()
      .map((ws) => /** @type {[WebSocket, SocketClient]} */ ([ws, ws.deserializeAttachment()]))
      .filter(([, client]) => filter(client));

  /**
   * List the open lock connections, as the clients they belong to.
   * @param {string} [except] Connection to leave out, e.g. one that is closing.
   * @returns {PresenceClient[]} Clients.
   */
  const listClients = (except) =>
    // A connection the instance has closed may still be listed until it’s gone
    sockets((client) => client && !client.closed && client.connection !== except).map(
      ([, client]) => client,
    );

  /**
   * List the open connections.
   * @returns {string[]} Connection IDs.
   */
  const listConnections = () => sockets().map(([, client]) => client.connection);

  /**
   * Send a message to every lock connection that hasn’t been closed.
   * @param {string} data Message, as JSON.
   */
  const sendToAll = (data) => {
    ctx.getWebSockets().forEach((ws) => {
      try {
        if (!ws.deserializeAttachment()?.closed) {
          ws.send(data);
        }
      } catch {
        // The connection is closing; its close handler takes care of it
      }
    });
  };

  /**
   * Close the connections whose session has ended, e.g. expired, so an idle one, which sends nothing
   * that would get its session checked, stops receiving. This is best effort: if it fails, the
   * waiting messages are sent all the same, and the next check tries again.
   * @returns {Promise<void>}
   */
  const sweep = async () => {
    const data = /** @type {string[]} */ (queue);
    /** @type {Promise<void> | undefined} */
    let closing;

    try {
      const clients = sockets((client) => client && !client.closed).map(([, client]) => client);
      const ended = new Set(
        (await listEndedClients(getDb(), clients)).map(({ connection }) => connection),
      );

      // Marks them closed at once, before it waits for anything
      // eslint-disable-next-line no-use-before-define
      closing = disconnect((client) => !client?.closed && ended.has(client?.connection));
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to check the sessions of the lock connections', error);
    }

    queue = undefined;
    data.forEach(sendToAll);

    try {
      await closing;
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error('Failed to close the lock connections of ended sessions', error);
    }
  };

  /**
   * Send a message to every lock connection, after closing those whose session has ended, if they
   * haven’t been checked for {@link SWEEP_INTERVAL}.
   * @param {Record<string, any>} message Message.
   * @returns {Promise<void>} Resolves once the message is sent.
   */
  const broadcast = (message) => {
    const data = JSON.stringify(message);

    if (queue) {
      queue.push(data);

      return sweeping;
    }

    const now = Date.now();

    if (now - lastSweep >= SWEEP_INTERVAL && ctx.getWebSockets().length) {
      lastSweep = now;
      queue = [data];
      sweeping = sweep();

      return sweeping;
    }

    sendToAll(data);

    return Promise.resolve();
  };

  /**
   * Tell everyone who has an entry open now.
   * @param {string} key Entry key.
   * @param {string} [except] Connection to leave out, e.g. one that is closing.
   */
  const broadcastViewers = (key, except) => {
    broadcast({ type: 'presence', key, viewers: listViewers(listClients(except), key) });
  };

  /**
   * Start the grace period of the locks just orphaned, if any, which the alarm then releases.
   * @param {Promise<boolean>} orphaning Orphaning of the locks, which tells whether there were any.
   * @returns {Promise<void>}
   */
  const startGracePeriod = async (orphaning) => {
    if (await orphaning) {
      await wakeAt(Date.now() + GRACE_PERIOD);
    }
  };

  /**
   * Close some of the lock connections. Their entries are no longer open there, and their locks get
   * the usual grace period.
   * @param {(client: SocketClient) => boolean} filter Function that tells which to close.
   * @returns {Promise<void>}
   */
  const disconnect = async (filter) => {
    const closing = sockets(filter);
    /** @type {Set<string>} */
    const openKeys = new Set();

    // Every one of the user’s connections is marked closed before anyone is told who has which
    // entry open, so none of them is still listed, and their close events change nothing more
    closing.forEach(([ws, client]) => {
      client.open?.forEach((key) => openKeys.add(key));
      ws.serializeAttachment({ ...client, closed: true });
    });
    openKeys.forEach((key) => broadcastViewers(key));

    await Promise.all(
      closing.map(async ([ws, { connection }]) => {
        await startGracePeriod(orphanLocks(getDb(), connection));

        try {
          ws.close(POLICY_VIOLATION, 'Access changed');
        } catch {
          // Already closed
        }
      }),
    );
  };

  /**
   * Close a user’s lock connections, e.g. once they’re disabled, signed out everywhere or given
   * another role. Their tabs connect again with a new ticket, which needs a valid session and
   * carries the current role, rather than keep acting with the one the connection was opened with.
   * @param {string} userId User ID.
   * @returns {Promise<void>}
   */
  const disconnectUser = (userId) => disconnect((client) => client.userId === userId);

  /**
   * Close the lock connections opened with a session, e.g. once it’s signed out, leaving the user’s
   * other sessions connected.
   * @param {string} sessionId Session ID.
   * @returns {Promise<void>}
   */
  const disconnectSession = (sessionId) => disconnect((client) => client.sessionId === sessionId);

  /**
   * Open a lock connection with a ticket. The new connection gets a snapshot of every lock.
   * @param {Request} request WebSocket upgrade request, with the ticket in the `ticket` query.
   * @returns {Promise<Response>} WebSocket response, or an error.
   */
  const accept = async (request) => {
    const user = await redeemTicket(getDb(), new URL(request.url).searchParams.get('ticket'));

    if (!user) {
      return errorResponse(401, 'invalid_ticket', 'The ticket is invalid or has expired.');
    }

    // Each tab has a connection; more than a few for one user are no use but to flood the others
    if (sockets((client) => client.userId === user.userId).length >= MAX_CONNECTIONS_PER_USER) {
      return errorResponse(429, 'too_many_connections', 'Close some of the open CMS tabs first.');
    }

    // Locks held by connections that are gone, e.g. before a restart, start their grace period, so
    // whoever held them, e.g. reconnecting now, can take them back
    await startGracePeriod(orphanDeadLocks(getDb(), listConnections()));

    const [client, server] = Object.values(new WebSocketPair());
    /** @type {LockClient} */
    const lockClient = { ...user, connection: crypto.randomUUID() };

    ctx.acceptWebSocket(server);
    server.serializeAttachment({ ...lockClient, windowStart: Date.now(), messages: 0 });
    server.send(
      JSON.stringify({
        type: 'snapshot',
        connection: lockClient.connection,
        user_id: lockClient.userId,
        locks: await listLocks(getDb()),
        presence: listPresence(listClients(lockClient.connection)),
      }),
    );

    return new Response(null, { status: 101, webSocket: client });
  };

  /**
   * Handle a message from a lock connection.
   * @param {WebSocket} ws Connection.
   * @param {string | ArrayBuffer} data Message.
   * @returns {Promise<void>}
   */
  const handleMessage = async (ws, data) => {
    const attachment = /** @type {SocketClient} */ (ws.deserializeAttachment());
    const now = Date.now();

    // A connection the instance has closed, or one of a tenant deleted meanwhile
    if (attachment.closed || !(await prepareStorage())) {
      return;
    }

    if (now - attachment.windowStart >= MESSAGE_WINDOW) {
      Object.assign(attachment, { windowStart: now, messages: 0 });
    }

    attachment.messages += 1;
    ws.serializeAttachment(attachment);

    if (attachment.messages > MESSAGE_LIMIT) {
      ws.close(POLICY_VIOLATION, 'Too many messages');

      return;
    }

    // The session may have expired or been deleted since the connection was opened
    if (!(await isSessionActive(getDb(), attachment))) {
      await disconnectSession(/** @type {string} */ (attachment.sessionId));

      return;
    }

    // Who has an entry open is kept with the connection, not in the database
    const presence = handlePresenceMessage(attachment, data);

    if (presence) {
      if (presence.open) {
        attachment.open = presence.open;
        ws.serializeAttachment(attachment);
      }

      if (presence.error) {
        ws.send(JSON.stringify({ type: 'error', code: presence.error }));
      } else if (presence.key) {
        broadcastViewers(presence.key);
      }

      return;
    }

    const { reply, broadcast: messages } = await handleLockMessage(getDb(), attachment, data, now);

    reply.forEach((message) => ws.send(JSON.stringify(message)));
    await Promise.all(messages.map((message) => broadcast(message)));
  };

  /**
   * Keep the locks of a closed connection for a grace period, so a reload doesn’t lose them, but
   * tell everyone at once that its entries are no longer open there.
   * @param {WebSocket} ws Connection.
   * @returns {Promise<void>}
   */
  const handleClose = async (ws) => {
    const {
      connection,
      open = [],
      closed,
    } = /** @type {SocketClient} */ (ws.deserializeAttachment());

    // Closed by the instance, which has dealt with it already, or of a tenant deleted meanwhile
    if (closed || !(await prepareStorage())) {
      return;
    }

    open.forEach((key) => broadcastViewers(key, connection));
    await startGracePeriod(orphanLocks(getDb(), connection));
  };

  return {
    accept,
    broadcast,
    disconnectUser,
    disconnectSession,
    listConnections,
    handleMessage,
    handleClose,
  };
};
