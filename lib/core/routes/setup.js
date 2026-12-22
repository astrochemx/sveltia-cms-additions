import {
  assertStrongAdminSecret,
  getAdminSecretState,
  verifyAdminSecret,
} from '../admin-secret.js';
import { addAllowedOrigin, getAllowedDomains } from '../allowed-domains.js';
import { logAudit } from '../audit.js';
import { getAuth } from '../auth/index.js';
import { cutOffUser } from '../auth/session.js';
import {
  countActiveAdmins,
  createUser,
  findUserByUsername,
  setPassword,
  toPublicUser,
  validateName,
  validatePrehash,
  validateUsername,
} from '../auth/users.js';
import { getDataKeys, rekeyDataKey, rewrapDataKey } from '../crypto/data-key.js';
import { rotateDataKey } from '../crypto/rotation.js';
import { revokeGitTokensForRequest, scheduleTokenRevocation } from '../git-tokens.js';
import { readJson } from '../http/body.js';
import { HttpError } from '../http/errors.js';
import { getSiteId, setSetting, SIGN_UP_PAUSED_SETTING } from '../settings.js';
import { deleteAllProviderAccounts } from '../store/provider-accounts.js';
import { listSessionUserIds } from '../store/rotation.js';
import { deleteSecretSettingRows } from '../store/settings.js';
import { deleteAllTokens } from '../store/tokens.js';
import { deleteAllSessions } from '../store/users.js';

/**
 * @import { Hono } from 'hono';
 * @import { AppEnv, DataKeys, Platform } from '../../types.js';
 */

/**
 * Register the endpoints authenticated with `ADMIN_SECRET`. They work from any origin, so the first
 * admin and the allowed domains can be set up before anything else exists.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerSetupRoutes = (app, platform) => {
  // What has been set up, for the setup wizard in the CMS. The site ID salts the password
  // derivation the wizard needs to create an admin
  app.get('/v1/setup/status', async (c) => {
    await verifyAdminSecret(c, platform);

    const db = c.get('db');
    const [dataKey, admins, allowedDomains, providerStatus, siteId] = await Promise.all([
      getDataKeys(db, /** @type {string} */ (c.env.ADMIN_SECRET)),
      countActiveAdmins(db),
      getAllowedDomains(db),
      c.get('gitProvider').getSetupStatus(db),
      getSiteId(db),
    ]);

    return c.json({
      site_id: siteId,
      // `weak` on a site set up with such a secret, which goes on working
      admin_secret: getAdminSecretState(c.env.ADMIN_SECRET),
      data_key: dataKey.status,
      admins,
      allowed_domains: allowedDomains,
      git_provider: c.get('gitProvider').id,
      ...providerStatus,
    });
  });

  // Create an admin, or reset an existing admin’s password. Used on the first run and to get back
  // in after a lockout
  app.post('/v1/setup/admin', async (c) => {
    await verifyAdminSecret(c, platform);

    const db = c.get('db');
    const body = await readJson(c);
    const username = validateUsername(body.username);
    const prehash = validatePrehash(body.prehash);
    const auth = await getAuth(c, platform);
    const existing = await findUserByUsername(db, username);
    let user;

    if (existing) {
      if (existing.role !== 'admin') {
        throw new HttpError(
          409,
          'not_an_admin',
          'This user isn’t an admin. Choose another username, or promote them as an admin.',
        );
      }

      // The person holding the secret chose this password, so it doesn’t need changing
      await setPassword(auth, existing.id, prehash, { mustChangePassword: false });
      // Whatever the old password let someone start ends too; the sessions are gone already
      await cutOffUser(c, platform, existing.id, { sessions: false });
      await (await auth.$context).internalAdapter.updateUser(existing.id, { banned: false });
      await logAudit(db, { action: 'setup.admin_reset', target: existing.id });
      user = await findUserByUsername(db, username);
    } else {
      user = await createUser(auth, {
        username,
        name: validateName(body.name ?? username),
        role: 'admin',
        prehash,
        mustChangePassword: false,
      });
      await logAudit(db, { action: 'setup.admin_create', target: user.id });
    }

    const origin = c.req.header('origin');
    const allowedDomains =
      body.allow_origin === true && origin ? await addAllowedOrigin(db, origin) : undefined;

    return c.json({
      user: toPublicUser(/** @type {any} */ (user)),
      ...(allowedDomains ? { allowed_domains: allowedDomains } : {}),
    });
  });

  // Re-wrap the data key after `ADMIN_SECRET` was changed, using the previous secret, replace it
  // when the previous secret was lost, or rotate it, e.g. after the secret may have leaked
  app.post('/v1/setup/secret', async (c) => {
    await verifyAdminSecret(c, platform);

    const db = c.get('db');
    const secret = /** @type {string} */ (c.env.ADMIN_SECRET);
    const { previous, rekey, rotate } = await readJson(c);

    if (typeof previous === 'string' && previous) {
      await rewrapDataKey(db, { previousSecret: previous, secret });
      await logAudit(db, { action: 'data_key.rewrap' });

      return c.json({ data_key: 'ok' });
    }

    if (rekey === true) {
      // Refuse to destroy data that can still be read
      if ((await getDataKeys(db, secret)).status === 'ok') {
        throw new HttpError(
          409,
          'data_key_unlocked',
          'The data key can be unlocked with the current admin secret, so it doesn’t need a re-key.',
        );
      }

      // Users are matched on the provider’s numeric user ID alone, and with the connection
      // forgotten, the next one can’t tell whether it’s to another instance, where the same IDs
      // mean other people. Every provider’s accounts are unlinked, as the secrets of one used before
      // are deleted too; admins link users again by username. Done first, as a re-key that fails
      // halfway can’t be run again once the data key is replaced
      await deleteAllProviderAccounts(db);
      // Nor may a sign-up rule make a new account for someone before they’re linked again
      await setSetting(db, SIGN_UP_PAUSED_SETTING, true);

      const version = await rekeyDataKey(db, secret);
      const deleted = await deleteSecretSettingRows(db);

      // The connection can’t be used without its secrets, e.g. the GitHub App’s private key, so it
      // has to be set up again
      await c.get('gitProvider').forgetConnection(db);

      // Sessions were signed with a key derived from the old data key, so they’re invalid now, and
      // the tokens can no longer be decrypted to revoke them. GitHub’s expire within an hour; those
      // of a provider whose tokens don’t expire, e.g. Gitea, are swept once it’s connected again
      await deleteAllSessions(db);
      await deleteAllTokens(db);
      await logAudit(db, { action: 'data_key.rekey', meta: { version, deleted } });

      return c.json({ data_key: 'ok', deleted });
    }

    if (rotate === true) {
      // A weak secret that unlocks the current key passes the check above, but the new key mustn’t be
      // wrapped with it
      assertStrongAdminSecret(secret);

      const userIds = platform.realtime ? await listSessionUserIds(db) : [];
      const { version, rotated, discarded } = await rotateDataKey(db, secret);

      await logAudit(db, { action: 'data_key.rotate', meta: { version, rotated, discarded } });

      // Whoever had the secret may have a session’s Git token too, so those handed out are revoked,
      // and tokens shared by a role are rotated. Done after the rotation: with the sessions ended,
      // none can be handed out again, the new keys decrypt the re-encrypted tokens, and a rotation
      // that fails revokes nothing
      try {
        // The new key, which the current secret has just wrapped
        const { keys } = /** @type {{ keys: DataKeys }} */ (await getDataKeys(db, secret));

        await revokeGitTokensForRequest(c, platform, keys, { everyone: true });
      } catch (error) {
        // The key is rotated all the same; what’s marked for revocation is tried again by the jobs
        // eslint-disable-next-line no-console
        console.error(error);

        const at = await scheduleTokenRevocation(db);

        if (at !== null) {
          await platform.scheduler.wakeAt(c.env, at);
        }
      }

      // The sessions have ended with the rotation, and so do the connections opened with them
      await Promise.allSettled(
        userIds.map((userId) => platform.realtime?.disconnectUser(c.env, userId)),
      );

      return c.json({ data_key: 'ok', version, rotated, discarded });
    }

    throw new HttpError(400, 'invalid_body', 'Send `previous`, `rekey: true` or `rotate: true`.');
  });
};
