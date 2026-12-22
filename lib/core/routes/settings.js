import { getAllowedDomains, setAllowedDomains } from '../allowed-domains.js';
import { auditRequest } from '../audit.js';
import { requireDataKeys } from '../auth/index.js';
import { requireSessionUnder } from '../auth/session.js';
import { toPublicUser } from '../auth/users.js';
import {
  getCommitAuthorMode,
  setCommitAuthorMode,
  validateCommitAuthorMode,
} from '../commit-author.js';
import { PRODUCT_NAME } from '../constants.js';
import { getCredentials, setCredentials, validateCredentials } from '../credentials.js';
import {
  EmailError,
  getCmsPages,
  getEmailErrorCode,
  getEmailStatus,
  getEmailTransport,
  isEmailAvailable,
  recordCmsPage,
  sendEmail,
  setEmailProvider,
  setEmailSender,
  validateCmsPage,
  validateEmailProviderChange,
  validateEmailSender,
} from '../email.js';
import { getErrorCode } from '../git-provider.js';
import { readJson } from '../http/body.js';
import { getNothingToChangeError, HttpError } from '../http/errors.js';
import { consumeUserRateLimit } from '../rate-limit.js';
import { isSignUpPaused, setSetting, SIGN_UP_PAUSED_SETTING } from '../settings.js';
import {
  canProviderSignIn,
  EMAIL_SIGN_IN_METHOD,
  getSignInMethods,
  getSignInPage,
  getSignUpRules,
  SIGN_IN_METHODS_SETTING,
  SIGN_IN_PAGE_SETTING,
  SIGN_UP_RULES_SETTING,
  validateSignInMethods,
  validateSignInPage,
  validateSignUpRules,
} from '../sign-in.js';

/**
 * @import { Context, Hono } from 'hono';
 * @import { AppEnv, Platform } from '../../types.js';
 * @import { CommitAuthorMode } from '../commit-author.js';
 * @import { EmailProvider, EmailSender } from '../email.js';
 * @import { DataKeys } from '../../types.js';
 * @import { GroupVisibility } from '../git-provider.js';
 * @import { SignInMethods, SignInPage, SignUpRule } from '../sign-in.js';
 */

/**
 * How long to wait for the provider to say which members of the sign-up rules’ groups the service
 * can see, as the settings are shown, and saved, without the answers it hasn’t given by then.
 */
export const GROUP_VISIBILITY_TIMEOUT = 3000;

/**
 * Ask the provider which members of the sign-up rules’ groups the service can see, where the
 * repository alone can’t tell, e.g. a GitLab project access token sees none of those of a private
 * group, and a Gitea bot outside an organization only its public members. Nothing is asked while
 * the connection can’t be read, e.g. the data key is locked, and an answer that takes longer than
 * {@link GROUP_VISIBILITY_TIMEOUT} is left out.
 * @param {Context<AppEnv>} c Hono context.
 * @param {string[]} groups Groups.
 * @returns {Promise<Map<string, GroupVisibility>>} The provider’s answers, without the groups it
 * couldn’t answer for.
 */
const getRuleGroupVisibility = async (c, groups) => {
  /** @type {Map<string, GroupVisibility>} */
  const visibility = new Map();
  const unique = [...new Set(groups)];

  if (!unique.length) {
    return visibility;
  }

  const db = c.get('db');
  const provider = c.get('gitProvider');
  /** @type {import('../git-provider.js').ProviderConnection | null} */
  let connection;

  try {
    connection = await provider.connect(db, await requireDataKeys(c));
  } catch {
    return visibility;
  }

  const getGroupVisibility = connection?.getGroupVisibility?.bind(connection);

  if (!getGroupVisibility) {
    return visibility;
  }

  /** @type {ReturnType<typeof setTimeout> | undefined} */
  let timer;
  /** @type {Promise<null>} */
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(null), GROUP_VISIBILITY_TIMEOUT);
  });
  // At once, and no longer than a few seconds, so a provider that stalls doesn’t hold up the
  // settings, which every visit to the Administration page loads
  const answers = await Promise.all(
    unique.map((group) => Promise.race([getGroupVisibility(group), timeout])),
  );

  clearTimeout(timer);

  unique.forEach((group, index) => {
    const answer = answers[index];

    if (answer) {
      visibility.set(group, answer);
    }
  });

  return visibility;
};

/**
 * Refuse a sign-up rule an admin adds for a group the service can’t see the members of at all. A
 * rule kept as it was is left, with a warning in the settings, as is one for a group whose public
 * members only can be seen, and one the provider couldn’t answer for: sign-up then tells someone
 * the provider couldn’t check.
 * @param {Context<AppEnv>} c Hono context.
 * @param {SignUpRule[]} rules Rules, as they’ll be saved.
 * @param {Map<string, GroupVisibility>} visibility What the service can see of their groups.
 * @returns {Promise<void>}
 * @throws {HttpError} If the service can’t see the members of a new rule’s group.
 */
const checkAddedRuleGroups = async (c, rules, visibility) => {
  const provider = c.get('gitProvider');
  const current = new Set((await getSignUpRules(c.get('db'), provider)).map(({ org }) => org));
  const hidden = rules.find(({ org }) => !current.has(org) && visibility.get(org) === 'none');

  if (hidden) {
    throw new HttpError(
      400,
      getErrorCode(provider, 'rule_group_not_connected'),
      `The service can’t see who belongs to the ${provider.label} ${provider.groupRule.label} ` +
        `${hidden.org}.`,
    );
  }
};

/**
 * Settings an admin sends, checked, with what checking them needed to know.
 * @typedef {object} SettingsUpdate
 * @property {CommitAuthorMode | undefined} commitAuthor Commit author mode, if sent.
 * @property {SignInMethods | undefined} signInMethods Sign-in methods, if sent.
 * @property {SignInPage | undefined} signInPage Sign-in page’s layout, if sent.
 * @property {EmailSender | null | undefined} emailSender Email sender, if sent: `null` clears it.
 * @property {EmailProvider | undefined} emailProvider What sends email, if sent.
 * @property {string | null | undefined} emailApiKey Email provider’s API key, if sent: `null`
 * removes it.
 * @property {DataKeys | undefined} dataKeys Keys derived from the data key, to save the API key with.
 * @property {string | undefined} cmsPage CMS page the admin is saving from, if sent.
 * @property {SignUpRule[] | undefined} signUpRules Sign-up rules, if sent.
 * @property {boolean | undefined} signUpPaused Whether sign-up rules are paused, if sent.
 * @property {SignInMethods} currentMethods Sign-in methods as they are.
 * @property {Map<string, GroupVisibility> | undefined} visibility What the service can see of the
 * sign-up rules’ groups, if they were sent.
 */

/**
 * Check the settings an admin sends, everything before anything is saved, but the allowed domains,
 * which are checked as they’re saved.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Platform} platform Platform services.
 * @param {Record<string, any>} body Request body.
 * @returns {Promise<SettingsUpdate>} Checked settings.
 * @throws {HttpError} If there is nothing to change, or a setting is invalid or can’t work.
 */
const validateSettings = async (c, platform, body) => {
  const db = c.get('db');
  const provider = c.get('gitProvider');

  const keys = [
    'allowed_domains',
    'commit_author',
    'sign_in_methods',
    'sign_in_page',
    'sign_up_rules',
    'sign_up_paused',
    'email_sender',
    'email_provider',
    'email_api_key',
    'cms_page',
  ];

  if (!keys.some((key) => key in body)) {
    throw getNothingToChangeError();
  }

  // Check everything before saving anything: the allowed domains are checked as they’re saved
  const commitAuthor =
    'commit_author' in body ? validateCommitAuthorMode(body.commit_author) : undefined;

  const signInMethods =
    'sign_in_methods' in body ? validateSignInMethods(body.sign_in_methods, provider) : undefined;

  if ('sign_up_paused' in body && typeof body.sign_up_paused !== 'boolean') {
    throw new HttpError(400, 'invalid_body', '`sign_up_paused` must be `true` or `false`.');
  }

  const signInPage = 'sign_in_page' in body ? validateSignInPage(body.sign_in_page) : undefined;
  const emailSender = 'email_sender' in body ? validateEmailSender(body.email_sender) : undefined;

  const {
    provider: emailProvider,
    apiKey: emailApiKey,
    nextProvider: nextEmailProvider,
    hasApiKey,
  } = await validateEmailProviderChange(db, body);

  // Needed to save the key, so a change fails before anything is saved
  const dataKeys = emailApiKey ? await requireDataKeys(c) : undefined;

  // The page the admin is saving from, which a link sent by email may then lead to
  const cmsPage =
    'cms_page' in body ? validateCmsPage(body.cms_page, c.req.header('origin')) : undefined;

  // Turning on what can’t work would offer people a sign-in button that fails. A method that’s
  // on already is left as it is, as the CMS sends it along with the sign-up rules, and `/version`
  // doesn’t offer it until it can work
  const currentMethods = await getSignInMethods(db, provider);

  if (
    signInMethods?.[provider.id] &&
    !currentMethods[provider.id] &&
    !(await canProviderSignIn(db, provider))
  ) {
    throw new HttpError(
      409,
      'provider_sign_in_unavailable',
      `Signing in with ${provider.label} needs an OAuth application first.`,
    );
  }

  // The sender may be set in the same request
  if (
    signInMethods?.[EMAIL_SIGN_IN_METHOD] &&
    !currentMethods[EMAIL_SIGN_IN_METHOD] &&
    !(await isEmailAvailable(db, platform, c.env, {
      sender: emailSender,
      provider: nextEmailProvider,
      hasApiKey,
    }))
  ) {
    throw new HttpError(
      409,
      'email_sign_in_unavailable',
      'Signing in with a link sent by email needs email sending and a sender address first.',
    );
  }

  const signUpRules =
    'sign_up_rules' in body
      ? validateSignUpRules(body.sign_up_rules, provider, await provider.getRepository(db))
      : undefined;

  const visibility = signUpRules
    ? await getRuleGroupVisibility(
        c,
        signUpRules.map(({ org }) => org),
      )
    : undefined;

  if (signUpRules) {
    await checkAddedRuleGroups(
      c,
      signUpRules,
      /** @type {Map<string, GroupVisibility>} */ (visibility),
    );
  }

  return {
    commitAuthor,
    signInMethods,
    signInPage,
    emailSender,
    emailProvider,
    emailApiKey,
    dataKeys,
    cmsPage,
    signUpRules,
    signUpPaused: body.sign_up_paused,
    currentMethods,
    visibility,
  };
};

/**
 * Save the settings an admin sends, once they’ve been checked with {@link validateSettings}.
 * @param {Context<AppEnv>} c Hono context.
 * @param {Record<string, any>} body Request body.
 * @param {SettingsUpdate} settings Checked settings.
 * @returns {Promise<Record<string, any>>} What changed, to log.
 * @throws {HttpError} If the allowed domains are invalid.
 */
const saveSettings = async (
  c,
  body,
  {
    commitAuthor,
    signInMethods,
    signInPage,
    emailSender,
    emailProvider,
    emailApiKey,
    dataKeys,
    cmsPage,
    signUpRules,
    signUpPaused,
    currentMethods,
  },
) => {
  const db = c.get('db');
  const actorId = c.get('user').id;
  /** @type {Record<string, any>} */
  const changes = {};

  if ('allowed_domains' in body) {
    // The site the admin is using must stay allowed, or they’d lock themselves out
    changes.allowed_domains = await setAllowedDomains(db, body.allowed_domains, {
      actorId,
      currentOrigin: c.req.header('origin'),
    });
  }

  if (commitAuthor) {
    await setCommitAuthorMode(db, commitAuthor, { actorId });
    changes.commit_author = commitAuthor;
  }

  if (signInMethods) {
    // The methods left out stay as they are
    const methods = { ...currentMethods, ...signInMethods };

    await setSetting(db, SIGN_IN_METHODS_SETTING, methods, { actorId });
    changes.sign_in_methods = methods;
  }

  // Kept while signing in with a link sent by email is off, but only shown while it works
  if (signInPage) {
    await setSetting(db, SIGN_IN_PAGE_SETTING, signInPage, { actorId });
    changes.sign_in_page = signInPage;
  }

  if (emailSender !== undefined) {
    await setEmailSender(db, emailSender, { actorId });
    changes.email_sender = emailSender;
  }

  if (emailProvider !== undefined || emailApiKey !== undefined) {
    await setEmailProvider(
      db,
      dataKeys,
      { provider: emailProvider, apiKey: emailApiKey },
      { actorId },
    );

    if (emailProvider) {
      changes.email_provider = emailProvider;
    }

    // Never the key itself
    if (emailApiKey !== undefined) {
      changes.email_api_key = emailApiKey ? 'set' : 'removed';
    }
  }

  if (cmsPage) {
    const pages = await recordCmsPage(db, cmsPage, { actorId });

    // Logged only once it changes, as the CMS sends it with every save
    if (pages) {
      changes.cms_pages = pages;
    }
  }

  if (signUpRules) {
    await setSetting(db, SIGN_UP_RULES_SETTING, signUpRules, { actorId });
    changes.sign_up_rules = signUpRules;
  }

  if (signUpPaused !== undefined) {
    await setSetting(db, SIGN_UP_PAUSED_SETTING, signUpPaused, { actorId });
    changes.sign_up_paused = signUpPaused;
  }

  return changes;
};

/**
 * Rate limit on test emails, which go to the admin sending them, so a stolen session can’t spend
 * the account’s sending limits.
 */
const TEST_EMAIL_LIMIT = { limit: 5, windowSeconds: 600 };

/**
 * Largest body of the credentials: the most API keys, with the longest IDs and values.
 */
const MAX_CREDENTIALS_BYTES = 1024 * 1024;

/**
 * Register the settings endpoints, which only admins can use: the allowed domains, the commit
 * author, sign-in methods and sign-up rules, the email sender and the CMS pages its links lead to,
 * and the shared credentials. The Git provider’s own settings, e.g. the GitHub App’s, are its
 * adapter’s.
 * @param {Hono<AppEnv>} app App.
 * @param {Platform} platform Platform services.
 */
export const registerSettingsRoutes = (app, platform) => {
  requireSessionUnder(app, '/v1/settings', platform, { role: 'admin' });

  /**
   * Get the plain settings.
   * @param {Context<AppEnv>} c Hono context.
   * @param {Map<string, GroupVisibility>} [visibility] What the service can see of the sign-up
   * rules’ groups, if it’s been asked already.
   * @returns {Promise<Record<string, any>>} Settings.
   */
  const getSettings = async (c, visibility) => {
    const db = c.get('db');
    const provider = c.get('gitProvider');
    const rules = await getSignUpRules(db, provider);
    const groups =
      visibility ??
      (await getRuleGroupVisibility(
        c,
        rules.map(({ org }) => org),
      ));

    return {
      allowed_domains: await getAllowedDomains(db),
      commit_author: await getCommitAuthorMode(db),
      sign_in_methods: await getSignInMethods(db, provider),
      // Whether the provider can sign people in over the connection, e.g. Gitea only with an OAuth
      // application, so the CMS can say why turning it on does nothing
      sign_in_available: await canProviderSignIn(db, provider),
      // The sign-in page’s layout: `default`, or `email` with only the email address
      sign_in_page: await getSignInPage(db),
      sign_up_rules: rules,
      // Whether no account is created by a rule, e.g. since a re-key unlinked every account
      sign_up_paused: await isSignUpPaused(db),
      // Whether the platform can send email, e.g. the Cloudflare binding is configured, and from
      // whom, which signing in with a link sent by email needs
      email: await getEmailStatus(db, platform, c.env),
      // The CMS pages a link sent by email may lead to, one per origin
      cms_pages: await getCmsPages(db),
      // The rules’ groups whose members the service can see only some of, `public`, or `none` of,
      // so the CMS can warn that the rule lets fewer people in, or nobody
      limited_rule_groups: Object.fromEntries(
        [...groups].filter(
          ([group, seen]) => seen !== 'all' && rules.some(({ org }) => org === group),
        ),
      ),
    };
  };

  app.get('/v1/settings', async (c) => c.json(await getSettings(c)));

  app.patch('/v1/settings', async (c) => {
    const body = await readJson(c);
    const settings = await validateSettings(c, platform, body);
    const changes = await saveSettings(c, body, settings);

    await auditRequest(c, { action: 'settings.update', meta: changes });

    return c.json(await getSettings(c, settings.visibility));
  });

  // Send a test email to the admin, from the sender, so they find out now if the domain isn’t set
  // up to send from, rather than when people try to sign in
  app.post('/v1/settings/email/test', async (c) => {
    const db = c.get('db');
    const user = c.get('user');
    const to = toPublicUser(user).email;
    const transport = await getEmailTransport(db, platform, c.env, () => requireDataKeys(c));

    if (!transport) {
      throw new HttpError(
        409,
        'email_unavailable',
        'Sending email needs the platform to support it and a sender address.',
      );
    }

    if (!to) {
      throw new HttpError(409, 'no_email', 'Your account has no email address to send to.');
    }

    await consumeUserRateLimit(platform, c, 'email_test', TEST_EMAIL_LIMIT);

    let failed = false;
    /** @type {unknown} */
    let failure;

    try {
      await sendEmail(transport, c.env, {
        to,
        subject: `Test email from ${PRODUCT_NAME}`,
        text:
          `This is a test email from ${PRODUCT_NAME} at ${platform.getBaseURL(c.req.raw)}, ` +
          `sent by ${user.username}. It means email can be sent from ${transport.sender.address}.`,
      });
    } catch (error) {
      failed = true;
      failure = error;
    }

    await auditRequest(c, {
      action: 'settings.email_test',
      ...(failed ? { meta: { error: getEmailErrorCode(failure) } } : {}),
    });

    if (failure instanceof EmailError) {
      throw new HttpError(502, `email_${failure.code}`, failure.message);
    }

    if (failed) {
      throw failure;
    }

    return c.json({ sent: true, to });
  });

  // The credentials every user gets, e.g. API keys and the deploy hook. Only the services are
  // logged, not the values
  app.put('/v1/settings/credentials', async (c) => {
    const db = c.get('db');
    const keys = await requireDataKeys(c);
    const credentials = validateCredentials(await readJson(c, { maxBytes: MAX_CREDENTIALS_BYTES }));

    await setCredentials(db, keys, credentials, { actorId: c.get('user').id });
    await auditRequest(c, {
      action: 'settings.credentials',
      meta: {
        api_keys: Object.keys(credentials.api_keys),
        deploy_hook: !!credentials.deploy_hook,
      },
    });
    // Open tabs load them again; the values aren’t sent over the socket
    await platform.realtime?.broadcast(c.env, { type: 'credentials' });

    return c.json(await getCredentials(db, keys));
  });
};
