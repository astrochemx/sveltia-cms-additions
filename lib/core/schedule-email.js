import { findUserById, toPublicUser } from './auth/users.js';
import { getDataKeyState } from './crypto/data-key.js';
import { getCmsPages, getEmailErrorCode, getEmailTransport, sendEmail } from './email.js';

/**
 * The email to the person who scheduled an entry that couldn’t be published, or whose schedule is
 * on hold.
 * @import { Database, Platform } from '../types.js';
 * @import { ScheduleError } from './schedules.js';
 * @import { ScheduleAction, ScheduleRowWithUser } from './store/schedules.js';
 */

/**
 * What the email to someone whose publish failed or is held says the reason is.
 * @type {Record<ScheduleError, string>}
 */
const ERROR_DESCRIPTIONS = {
  pull_request_not_found: 'Its pull request no longer exists.',
  pull_request_closed: 'Its pull request was closed.',
  pull_request_from_fork: 'Its pull request comes from a fork.',
  base_changed: 'Its pull request now goes to another branch.',
  head_moved: 'It was changed after it was scheduled, so it has to be checked again.',
  not_mergeable:
    'Its pull request couldn’t be merged, e.g. as a required check failed or it has a conflict.',
  not_allowed:
    'The Git host didn’t allow the service to merge its pull request, e.g. as the branch is ' +
    'protected.',
  missed: 'The service couldn’t get to it at the time, e.g. as it was unavailable.',
  provider_error: 'The Git host kept failing.',
  not_connected: 'The service’s connection to the Git host isn’t set up.',
  scheduler_lost_access: 'You may no longer publish or delete entries.',
};

/**
 * Subjects of the email to someone whose schedule failed or is held, by action.
 * @type {Record<ScheduleAction, { failed: string, held: string }>}
 */
const EMAIL_SUBJECTS = {
  publish: {
    failed: 'A scheduled entry couldn’t be published',
    held: 'A scheduled entry is on hold',
  },
  delete: {
    failed: 'A scheduled deletion couldn’t be carried out',
    held: 'A scheduled deletion is on hold',
  },
};

/**
 * What the email says didn’t happen, by action.
 * @type {Record<ScheduleAction, string>}
 */
const EMAIL_FAILURES = {
  publish: 'hasn’t been published',
  delete: 'hasn’t been carried out',
};

/**
 * Create the function that emails someone whose scheduled publish failed or is held, where email
 * can be sent and they have an address.
 * @param {object} args Arguments.
 * @param {Database} args.db Database.
 * @param {Platform} args.platform Platform services.
 * @param {any} args.env Platform bindings.
 * @returns {(row: ScheduleRowWithUser) => Promise<void>} Function.
 */
export const createScheduleNotifier =
  ({ db, platform, env }) =>
  async (row) => {
    const user = row.user_id ? await findUserById(db, row.user_id) : null;
    const email = user ? toPublicUser(user).email : null;

    if (!email) {
      return;
    }

    const transport = await getEmailTransport(db, platform, env, async () => {
      const state = await getDataKeyState(db, env.ADMIN_SECRET);

      if (state.status !== 'ok') {
        throw new Error('The data key is locked.');
      }

      return state.keys;
    }).catch(() => null);

    if (!transport) {
      return;
    }

    const [page] = await getCmsPages(db);
    const reason = ERROR_DESCRIPTIONS[/** @type {ScheduleError} */ (row.error)] ?? '';

    try {
      await sendEmail(transport, env, {
        to: email,
        subject: EMAIL_SUBJECTS[row.action][row.status === 'held' ? 'held' : 'failed'],
        text: [
          `The change “${row.title}” was scheduled for ` +
            `${new Date(row.publish_at).toUTCString()}, but it ` +
            `${row.status === 'held' ? 'is on hold' : EMAIL_FAILURES[row.action]}.`,
          reason,
          `Open the CMS to schedule it again${page ? `: ${page}` : '.'}`,
        ]
          .filter(Boolean)
          .join('\n\n'),
      });
    } catch (error) {
      // eslint-disable-next-line no-console
      console.error(`Scheduled publish email failed: ${getEmailErrorCode(error)}`);
    }
  };
