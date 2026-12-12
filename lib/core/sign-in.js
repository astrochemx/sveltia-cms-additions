import { getCmsPages, hasCmsPageOn, isEmailAvailable } from './email.js';
import { getErrorCode } from './git-provider.js';
import { HttpError } from './http/errors.js';
import { getSetting } from './settings.js';

/**
 * @import { Database, Platform } from '../types.js';
 * @import { GitProvider, GroupRule } from './git-provider.js';
 */

/**
 * Setting key of the sign-in methods turned on besides the password.
 */
export const SIGN_IN_METHODS_SETTING = 'sign_in_methods';

/**
 * Setting key of the sign-in page’s layout.
 */
export const SIGN_IN_PAGE_SETTING = 'sign_in_page';

/**
 * Layouts of the sign-in page: `default`, with the username and password, and `email`, with only
 * the email address to send a link to, for sites where everyone signs in by email.
 * @typedef {'default' | 'email'} SignInPage
 */

/**
 * Layouts of the sign-in page.
 * @type {SignInPage[]}
 */
const SIGN_IN_PAGES = ['default', 'email'];

/**
 * Setting key of the sign-up rules.
 */
export const SIGN_UP_RULES_SETTING = 'sign_up_rules';

/**
 * Key of signing in with a link sent by email among the sign-in methods. No provider has this ID.
 */
export const EMAIL_SIGN_IN_METHOD = 'email';

/**
 * Sign-in methods besides the password, which is always on: the provider’s, keyed by its ID, e.g.
 * `github`, and `email` for a link sent by email.
 * @typedef {Record<string, boolean>} SignInMethods
 */

/**
 * A rule that creates an account for someone who signs in without one. It can only create a new
 * account, never attach someone to an existing one, and it never gives the `admin` role.
 * @typedef {object} SignUpRule
 * @property {string} id ID.
 * @property {string} type Type, which names the provider’s group rule, e.g. `github_org` for
 * members of a GitHub organization. See {@link GroupRule}.
 * @property {string} org Group, e.g. a GitHub organization, which the service has to be able to
 * see the members of. The name predates other providers, and the CMS knows it.
 * @property {'editor' | 'viewer'} role Role of the accounts it creates.
 */

/**
 * Get the sign-in methods: the site’s provider and the email link. Only the site’s provider is
 * listed, as people can’t sign in with another one, e.g. one the site used before.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<SignInMethods>} Methods. All off by default.
 */
export const getSignInMethods = async (db, provider) => {
  const methods = await getSetting(db, SIGN_IN_METHODS_SETTING);

  return {
    [provider.id]: methods?.[provider.id] === true,
    [EMAIL_SIGN_IN_METHOD]: methods?.[EMAIL_SIGN_IN_METHOD] === true,
  };
};

/**
 * Get the sign-in page’s layout, as an admin has set it. The CMS only shows the email one while
 * signing in with a link sent by email works; see `GET /version`.
 * @param {Database} db Database.
 * @returns {Promise<SignInPage>} Layout. `default` by default.
 */
export const getSignInPage = async (db) =>
  (await getSetting(db, SIGN_IN_PAGE_SETTING)) === 'email' ? 'email' : 'default';

/**
 * Check the sign-in page’s layout sent by an admin.
 * @param {unknown} value Value.
 * @returns {SignInPage} Layout.
 * @throws {HttpError} If it’s invalid.
 */
export const validateSignInPage = (value) => {
  if (!SIGN_IN_PAGES.includes(/** @type {any} */ (value))) {
    throw new HttpError(
      400,
      'invalid_sign_in_page',
      `\`sign_in_page\` must be ${SIGN_IN_PAGES.map((page) => `\`${page}\``).join(' or ')}.`,
    );
  }

  return /** @type {SignInPage} */ (value);
};

/**
 * Check whether an admin has turned on signing in with a link sent by email. Whether it can work
 * is another matter; see {@link isEmailSignInAvailable}.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<boolean>} Result.
 */
export const isEmailSignInOn = async (db, provider) =>
  (await getSignInMethods(db, provider))[EMAIL_SIGN_IN_METHOD];

/**
 * Check whether the provider can sign people in over its connection, e.g. Gitea only with an OAuth
 * application. A provider that doesn’t say can.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @returns {Promise<boolean>} Result.
 */
export const canProviderSignIn = async (db, provider) => (await provider.canSignIn?.(db)) ?? true;

/**
 * Check whether people can sign in with the provider: it’s connected to the repository, can sign
 * people in over the connection, e.g. Gitea with an OAuth application, and, for a CMS on an origin,
 * an admin has saved the settings from a page there, which the sign-in returns to. Whether an
 * admin has turned it on is another matter; see {@link getSignInMethods}.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {object} [options] Options.
 * @param {string} [options.origin] Origin of the CMS asking, if known.
 * @returns {Promise<boolean>} Result.
 */
export const isProviderSignInAvailable = async (db, provider, { origin } = {}) =>
  (await provider.getRepository(db)) !== null &&
  (await canProviderSignIn(db, provider)) &&
  (!origin || hasCmsPageOn(await getCmsPages(db), origin));

/**
 * Check whether people can sign in with a link sent by email: the platform or an email provider
 * can send email, an admin has set the sender, and, for a CMS on an origin, has saved the settings
 * from a page there, which the links lead to. Whether an admin has turned it on is another matter; see
 * {@link getSignInMethods}.
 * @param {Database} db Database.
 * @param {Platform} platform Platform services.
 * @param {any} env Platform bindings.
 * @param {object} [options] Options.
 * @param {string} [options.origin] Origin of the CMS asking, if known.
 * @returns {Promise<boolean>} Result.
 */
export const isEmailSignInAvailable = async (db, platform, env, { origin } = {}) =>
  (await isEmailAvailable(db, platform, env)) &&
  (!origin || hasCmsPageOn(await getCmsPages(db), origin));

/**
 * Check the sign-in methods sent by an admin: the provider’s, the email link, or both. A method
 * left out stays as it is, e.g. for a CMS that only knows the provider’s.
 * @param {unknown} value Value.
 * @param {GitProvider} provider The site’s Git provider, the only one people can sign in with.
 * @returns {SignInMethods} Methods sent.
 * @throws {HttpError} If they’re invalid.
 */
export const validateSignInMethods = (value, provider) => {
  const sent = /** @type {Record<string, unknown>} */ (value ?? {});
  const keys = [provider.id, EMAIL_SIGN_IN_METHOD].filter((key) => key in sent);

  if (!keys.length || keys.some((key) => typeof sent[key] !== 'boolean')) {
    throw new HttpError(
      400,
      'invalid_sign_in_methods',
      `\`sign_in_methods.${provider.id}\` or \`sign_in_methods.${EMAIL_SIGN_IN_METHOD}\` must ` +
        'be a boolean.',
    );
  }

  return Object.fromEntries(keys.map((key) => [key, /** @type {boolean} */ (sent[key])]));
};

/**
 * Get the sign-up rules.
 * @param {Database} db Database.
 * @param {GitProvider} provider The site’s Git provider. Rules made for another one, before the
 * site changed providers, are left out.
 * @returns {Promise<SignUpRule[]>} Rules. None by default, so admins create everyone.
 */
export const getSignUpRules = async (db, provider) => {
  /** @type {SignUpRule[]} */
  const rules = (await getSetting(db, SIGN_UP_RULES_SETTING)) ?? [];

  return rules.filter(({ type }) => type === provider.groupRule.type);
};

/**
 * Check the sign-up rules sent by an admin. A group rule needs the service to be able to see who
 * belongs to the group, e.g. a GitHub App installed on the organization.
 * @param {unknown} value Value.
 * @param {GitProvider} provider The site’s Git provider.
 * @param {string | null} repository The site’s repository, as `owner/name`, if the provider is set
 * up.
 * @returns {SignUpRule[]} Rules.
 * @throws {HttpError} If they’re invalid.
 */
export const validateSignUpRules = (value, provider, repository) => {
  if (!Array.isArray(value) || value.length > 20) {
    throw new HttpError(400, 'invalid_rules', '`sign_up_rules` must be a list of up to 20 rules.');
  }

  const { groupRule } = provider;

  return value.map((rule) => {
    const { id, type, org, role } = rule ?? {};

    if (type !== groupRule.type || typeof org !== 'string' || !groupRule.isValidName(org)) {
      throw new HttpError(
        400,
        'invalid_rules',
        `A rule needs a ${provider.label} ${groupRule.label} name.`,
      );
    }

    if (role !== 'editor' && role !== 'viewer') {
      throw new HttpError(
        400,
        'invalid_rule_role',
        'A rule gives the editor or viewer role. Promote someone to admin by hand.',
      );
    }

    if (!groupRule.isConnected(org, repository)) {
      throw new HttpError(
        400,
        getErrorCode(provider, 'rule_group_not_connected'),
        `The service can’t see who belongs to this ${provider.label} ${groupRule.label}.`,
      );
    }

    return {
      id: typeof id === 'string' && id ? id : crypto.randomUUID(),
      type,
      org: groupRule.normalize(org),
      role,
    };
  });
};
