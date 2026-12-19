import { getSignUpRules } from './sign-in.js';
import { findProviderAccountRow } from './store/provider-accounts.js';
import { findRuleMember, touchRuleMember } from './store/users.js';

/**
 * Whether the people sign-up rules let in still belong to the organization or group of their rule.
 * It’s checked again before the service gives them anything: a Git token, or a pull request merged
 * for them at a set time.
 * @import { Database } from '../types.js';
 * @import { DataKeys } from './crypto/data-key.js';
 * @import { GitProvider, ProviderConnection } from './git-provider.js';
 * @import { SignUpRule } from './sign-in.js';
 */

/**
 * Whether someone still belongs to the group of their rule: they do, no longer do, or the provider
 * couldn’t tell, e.g. while it’s down.
 * @typedef {'member' | 'lapsed' | 'unknown'} RuleMembership
 */

/**
 * How often the membership of someone a sign-up rule let in is checked again while they keep using
 * a session, besides every sign-in with the provider.
 */
const RULE_RECHECK_INTERVAL = 60 * 60 * 1000;

/**
 * Check again whether someone a sign-up rule let in still belongs to its group. A rule that has
 * been removed since no longer covers them.
 * @param {ProviderConnection} connection Connection to the provider.
 * @param {SignUpRule[]} rules The site’s sign-up rules.
 * @param {string} ruleId Rule that let them in.
 * @param {string} login Their username on the provider.
 * @returns {Promise<RuleMembership>} Whether they still belong to the group.
 */
export const checkRuleMembership = async (connection, rules, ruleId, login) => {
  const rule = rules.find(({ id }) => id === ruleId);

  if (!rule) {
    return 'lapsed';
  }

  const isMember = await connection.isGroupMember(rule.org, login);

  if (isMember === null) {
    return 'unknown';
  }

  return isMember ? 'member' : 'lapsed';
};

/**
 * Check again, at most every hour, whether a user still belongs to the group of the sign-up rule
 * that let them in. Someone an admin created or adopted has no rule, and counts as a member.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string} userId User ID.
 * @param {() => Promise<DataKeys | null>} getKeys Function that gets the keys derived from the data
 * key, only called if the provider has to be asked, or `null` while it’s locked.
 * @returns {Promise<RuleMembership>} Whether they still belong to the group.
 */
export const checkRuleMember = async (db, provider, userId, getKeys) => {
  const member = await findRuleMember(db, userId);

  if (!member || (member.checked_at ?? 0) > Date.now() - RULE_RECHECK_INTERVAL) {
    return 'member';
  }

  const keys = await getKeys();

  if (!keys) {
    return 'unknown';
  }

  const [account, connection, rules] = await Promise.all([
    findProviderAccountRow(db, provider.id, { userId }),
    provider.connect(db, keys),
    getSignUpRules(db, provider),
  ]);

  if (!account || !connection) {
    return 'unknown';
  }

  const membership = await checkRuleMembership(connection, rules, member.rule_id, account.login);

  if (membership === 'member') {
    await touchRuleMember(db, userId);
  }

  return membership;
};
