# Setting up Sveltia CMS Additions

Sveltia CMS Additions runs on Cloudflare Workers, on the Free plan, and connects a site’s GitHub repository through a GitHub App of its own. Setting it up takes four steps: deploy the Worker, point the CMS at it, run the setup wizard, and go through the checklist at the end. One Worker can also serve [several sites](#several-sites-on-one-worker), e.g. an agency’s clients, each with its own users and data.

## 1. Deploy the Worker

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/sveltia/sveltia-cms-additions/tree/main/templates/cloudflare)

The button copies a small repository into your GitHub account, creates the Durable Object that stores the data, and deploys the Worker with Workers Builds. It asks for one value, `ADMIN_SECRET`. Generate it with:

```sh
openssl rand -base64 32
```

If you don’t have a terminal, the “Generate a Secret” button on the CMS setup page can create one too.

Keep it in a password manager. The secret has to look random, so a passphrase, a repeated pattern or the like is refused for a new setup, and when changing the secret. It unlocks the setup wizard, and the data stored in the database is encrypted with a key that it protects.

To deploy from your computer instead, copy `templates/cloudflare/` from this repository, then:

```sh
pnpm install
pnpm exec wrangler secret put ADMIN_SECRET
pnpm run deploy
```

Note the Worker’s URL, e.g. `https://sveltia-cms-additions.example.workers.dev`.

## 2. Point the CMS at it

In the CMS configuration of your site, use the GitHub backend with `auth_type: additions`, and the Worker’s URL as `base_url`:

```yaml
backend:
  name: github
  repo: owner/site
  branch: main
  auth_type: additions
  base_url: https://sveltia-cms-additions.example.workers.dev
```

## 3. Run the setup wizard

Open the CMS and choose **Use Admin Secret** on the sign-in page. The wizard:

1. creates the first admin account, and adds the site’s domain to the allowed domains;
2. registers a GitHub App for the site, and asks you to install it. Install it on **Only select repositories**, with just the site’s repository.

It shows one step at a time. Opened again once both are done, it sums up the setup, and **Reset Admin Password** sets a new password for an admin who can’t sign in.

Then sign in with the admin account. **Administration**, next to the other pages in the toolbar, lets you add people under **Users**, choose who can sign in with GitHub under **Sign-In**, edit the allowed domains under **Domains**, check the GitHub App under **GitHub**, share API keys and the deploy hook with everyone under **Credentials**, and read the audit log under **Audit Log**.

Signing in with GitHub returns to the CMS page an admin last saved the **Sign-In** settings from, as it does for a link sent by email (see [below](#signing-in-with-a-link-sent-by-email)). A site used on more than one domain, e.g. its production domain and `localhost`, needs the settings saved once from each, by an admin who signs in with a password there; until then, the sign-in page there doesn’t offer GitHub, and starting a sign-in fails with `unknown_cms_page`. The same goes for GitLab, Gitea and Forgejo.

**Audit Log** lists the events the service records, newest first, 50 at a time, from `GET /v1/audit` (admins only; added in v1.4.0). Pass `before=<id>` of the oldest event you have to get the next page; `has_more` says whether there is one. An event whose target is a user who still exists has their `target_username` too.

Keys entered under **Credentials**, e.g. for a translation service or cloud storage, are used by everyone who signs in, unless they enter their own in Settings. The CMS calls these services from the browser, so anyone who can sign in can read the keys: only share keys you’re happy for the whole team to have.

If you forget the admin password, the wizard can reset it with the admin secret. If you lose the admin secret, set a new one in the Cloudflare dashboard, open the wizard with it, and choose **Start Over**: passwords are kept, but everyone is signed out and the GitHub App’s private key has to be uploaded again. Accounts on the Git provider are unlinked too, so an admin has to link each user again by username before they can sign in with it. Sign-ups by rule are paused until an admin turns them back on in Administration.

Changing `ADMIN_SECRET` and re-wrapping the data key with the previous secret keeps the same data key, so someone who had the old secret and a copy of the database still has that key. After a suspected leak of the secret, change it, re-wrap, then rotate the data key by sending `{ "rotate": true }` to `POST /v1/setup/secret` with the new secret; like a re-wrap, this is refused if the secret doesn’t look random. This encrypts everything stored with a new key, signs everyone out and revokes the Git tokens the service handed to them (on GitLab, it rotates the role tokens instead), keeping connections and passwords. It can’t take back what may have been read already, so also replace the keys and tokens the service stored, e.g. the GitHub App’s private key, at the Git provider and other services.

## 4. Check your setup

1. Turn on two-factor authentication for the Cloudflare and GitHub accounts. Give Cloudflare members the smallest role that works, and scope API tokens.
2. Keep `ADMIN_SECRET` in a password manager, and nowhere else.
3. Make sure the GitHub App is installed on the site’s repository only.
4. Add a ruleset to the repository that blocks force pushes and restricts deletions on the default branch and on tags, without the app on its bypass list. The **GitHub** section of Administration warns you until there is one.
5. Move deployment secrets to environment secrets limited to protected branches, so a change pushed through the CMS can’t reach them.
6. Check the allowed domains. Besides letting a site use the service, they decide where sign-in codes may be sent, so list only sites you control. Codes only go to a domain listed as it is, not through a wildcard, and on it, to the CMS page an admin last saved the settings from. Entries match any port on the host, so list only hosts where every port is yours (sign-in codes still go only to the exact recorded CMS page). Prefer exact hostnames; a wildcard is only accepted as a leading `*.`, e.g. `*.example.com`, and never on a domain others can get subdomains of, e.g. `*.pages.dev` or `*.netlify.app`. Entries saved by an earlier version with a wildcard elsewhere, e.g. `example.*`, no longer match anything.
7. Pin the version of Sveltia CMS your site loads, and add a Content Security Policy to the CMS page.
8. Watch this repository’s releases, and update when the Administration page says a new one is out.

A few things work as designed, but are worth knowing:

- Someone who signs in with GitHub gets a token of their own, with the access GitHub gives them, whatever their role in the CMS. A viewer who can write to the repository on GitHub can write through the CMS.
- Every signed-in user gets the shared credentials, viewers included.
- Someone who has signed in with the Git provider can schedule publishing only if they have write access to the repository there, checked when they schedule and again before the service merges. On a Gitea or Forgejo organization’s repository, this takes their own token: once the instance has refused it, their scheduled entries are held, and they can’t schedule any, until they sign in with the instance again.
- Wrong admin secrets are rate-limited per client and for every client together. Other people’s wrong attempts can’t lock you out, but your own address is refused for up to 10 minutes, even with the right secret, after too many wrong ones. Guessing from many addresses is only stopped by a random secret.

## Gitea and Forgejo

The service can connect to a Gitea or Forgejo instance instead of GitHub. Neither can make a token limited to a role, so the site needs two bot accounts on the instance:

- An **editor bot** with write access to the repository, whose tokens editors and admins get.
- A **viewer bot** with read access, whose tokens viewers get.

Use them for this site only: give them access to the repository as collaborators, not as admins, and to nothing else, as Gitea can’t limit a token to one repository. Forgejo 15 or later can, and the service does. The Administration page only says tokens are limited once that has been verified, and otherwise tells you to give the bots access to this repository only. The bots can’t use two-factor authentication, as the service creates their tokens with their passwords, which it keeps encrypted. It creates a token per session, hands it out for an hour, then deletes it, and deletes any of the bots’ tokens named after the site it no longer knows of. For a sign-up rule, the editor bot sees every member of the organization only if it belongs to it; otherwise it sees those whose membership is public, and the Administration page warns that the rule lets only them in.

Connect the service with `POST /v1/setup/gitea` or `/v1/setup/forgejo`, with the admin secret, sending the instance’s `url`, the `repo` as `owner/name`, and the bots’ `editor` and `viewer` credentials as `{ login, password }`. Add `oauth: { client_id, client_secret }` of an OAuth application on the instance to let people with an account there sign in with it; its redirect URI is `https://<your-service>/v1/auth/callback/gitea` or `…/forgejo`. Admins can check the connection with `GET /v1/settings/gitea` and replace it with `PUT`, e.g. after a bot’s password changed. Leaving `oauth` out keeps the OAuth application, and `oauth: null` removes it. Moving to another instance URL leaves the OAuth application behind, so its secret never reaches the new instance, and revokes and forgets the tokens of the people who signed in with their own account. It also unlinks everyone’s account on the old instance, as its numeric user IDs belong to other people on the new one: give each person their username on the new instance again, or a password with **Reset Password**, as they can’t sign in with the old account any more; someone a sign-up rule lets in before then gets a new account. Admins who sign in only with the old instance lose access too once their session ends: have another admin give them a password with **Reset Password** first, or use **Reset Admin Password** in the setup wizard afterwards. A bot account can only be swapped for another once all of its tokens have been deleted; until then, the service answers `tokens_pending`. Changing the admin secret without the previous one loses the bots’ passwords: connect again, which deletes the tokens the service handed out before, or delete them in each bot’s settings on the instance. The setup wizard of Sveltia CMS doesn’t offer this yet.

## GitLab

The service can also connect to a project on GitLab.com or a self-managed GitLab. GitLab can’t make a token limited to a role on request, so the admin gives the service a token per role:

- An **editor token** with the Developer role and the `api` scope, which editors and admins get.
- A **viewer token** with the Reporter role and the `read_api` and `self_rotate` scopes, which viewers get.

Either can be a project access token, which GitLab.com offers on Premium and Ultimate and self-managed GitLab on every tier, or the personal access token of a service account (Premium and Ultimate) or of a user made for the purpose, added to the project, which works on every tier. Neither may have the Maintainer or Owner role. Everyone with a role shares its token, so it can’t be revoked for one person: the service rotates it, with the token itself, whenever someone loses access, e.g. when they’re disabled or their role changes, and every week. Each rotated token lasts 30 days, so tokens keep working for a while should the rotations stop.

Because everyone with a role holds its token, any of them could also rotate or revoke it on GitLab, which cuts off the others with that role until an admin enters new tokens. Once the service finds that GitLab rejects a token, it stops handing it out, and the Administration page reports which one; enter new tokens, and revoke any made from the old one on GitLab. A project access token is the safer choice than a user’s personal access token: a personal token with the `api` scope can also change that account, e.g. add SSH keys.

Sign-up rules that let the members of a group in check membership with the editor token, which needs to see the group’s members. A project access token can’t see those of a private group, as its bot is a member of the project only, so the service refuses a sign-up rule for such a group when it’s added. A rule added before the service checked this, before the group became private or before the token was replaced is flagged on the Administration page, and fails its checks: someone signing up is told GitLab couldn’t check, someone a rule let in earlier can’t sign in with GitLab again, and whether they’re still a member is never checked, so their current sessions keep working after they leave the group. The entries they schedule aren’t published either, as the service has to confirm that they’re still a member first. For such rules, use a service account’s or such a user’s token instead, and add the account to the group, e.g. as a Guest, as well as to the project with the Developer role.

GitLab protects the default branch so only Maintainers can push to it by default, which the editor token can’t; the connection’s status says so. Allow Developers to push to it in the project’s protected branch settings, or use Editorial Workflow.

Connect the service with `POST /v1/setup/gitlab`, with the admin secret, sending the instance’s `url` (GitLab.com by default), the `project` path, e.g. `group/subgroup/project`, and the `editor_token` and `viewer_token`. Add `oauth: { client_id, client_secret }` of an OAuth application on GitLab, with the `api` and `read_user` scopes and the redirect URI `https://<your-service>/v1/auth/callback/gitlab`, to let people with a GitLab account sign in with it. Admins can check the connection with `GET /v1/settings/gitlab` and replace it with `PUT`. Leaving `oauth` out keeps the OAuth application, and `oauth: null` removes it. Moving to another instance URL leaves the OAuth application behind, so its secret never reaches the new instance, and revokes and forgets the tokens of the people who signed in with their own account. It also unlinks everyone’s account on the old instance, as its numeric user IDs belong to other people on the new one: give each person their username on the new instance again, or a password with **Reset Password**, as they can’t sign in with the old account any more; someone a sign-up rule lets in before then gets a new account. Admins who sign in only with the old instance lose access too once their session ends: have another admin give them a password with **Reset Password** first, or use **Reset Admin Password** in the setup wizard afterwards. After replacing the tokens, revoke the old ones on GitLab: the service no longer knows them.

## Signing in with a link sent by email

People with an email address on their account can sign in with a link sent to it instead of a password. The service sends it through [Cloudflare Email Service](https://developers.cloudflare.com/email-service/get-started/send-emails/), which needs:

- A domain on Cloudflare DNS to send from. Onboard it under **Compute** > **Email Service** > **Email Sending**, which adds the DNS records it needs.
- The Workers Paid plan, to send to anyone. On the Workers Free plan, Email Service only sends to the [destination addresses](https://developers.cloudflare.com/email-service/configuration/destination-addresses/) verified in your account, up to 200, which may be enough for a small team.
- A `send_email` binding named `EMAIL`. Add this to `wrangler.jsonc` and deploy:

  ```jsonc
  "send_email": [{ "name": "EMAIL" }],
  ```

Instead of Email Service, the service can send email through [Resend](https://resend.com/) or [Postmark](https://postmarkapp.com/), on any plan and without the binding. As an admin, set `email_provider: 'resend'` or `'postmark'` with `PATCH /v1/settings`, along with `email_api_key`: a Resend API key with sending access, or a Postmark server token. The key is encrypted with the data key and never given back; `GET /v1/settings` only says whether one is saved, as `email.api_key_set`. A key belongs to its provider: switching to the other one needs its own key, and `email_provider: 'platform'` goes back to Email Service and removes the key. The sender’s domain has to be verified with the provider, as a Resend domain or a Postmark sender signature, and a provider that refuses the key fails a test email with `email_api_key_rejected`.

Then, as an admin, set the address emails come from, on the onboarded domain, with `PATCH /v1/settings` and `email_sender: { address, name }`, where the name is optional. `POST /v1/settings/email/test` sends a test email to your own address, which tells you right away if Email Service refuses to send, e.g. as the domain isn’t onboarded yet. Turn the sign-in method on with `sign_in_methods: { email: true }`; `GET /version` lists `email` among the sign-in methods while it’s on, the binding and the sender are there, and a CMS page is recorded on the domain asking (see below). In Sveltia CMS, all of this is in the Sign-In section of the Administration page.

The CMS asks for a link with `POST /v1/auth/email-link`, sending the `login`, which is a username or an email address, along with the same PKCE parameters as a sign-in through the Git provider: `redirect_uri`, `state` and `code_challenge`. The link leads back to `redirect_uri` with a one-time `code` and the `state`, and the CMS exchanges the code for a session at `/v1/auth/token`. A few things follow from this:

- The link only works in the browser that asked for it, as the code is useless without the PKCE verifier, which never leaves that browser. Someone the email is forwarded to, or a mail scanner that opens the link, can’t sign in with it.
- The email also carries an 8-digit code, which the user can type into the page that asked for the link instead, e.g. when they read their email on their phone and sign in on their computer. The CMS exchanges it at `/v1/auth/token` with `grant_type: 'email_code'`, `email_code`, and the same `code_verifier` and `redirect_uri`, so it only works in that browser too. A wrong guess fails with `invalid_email_code`; the third one, like opening the link, uses up both the code and the link, and fails with `invalid_grant`.
- The link and its code work once, within 15 minutes. Changing the user’s email address, password or role, disabling them or signing them out makes it stop working.
- The answer is the same whether or not there is such a user, and whether a link was sent, so nobody can find out who has an account. A link is never sent to someone disabled, or to someone who still has a temporary password, which they have to change with the password first. Emails that couldn’t be sent are in the audit log as `auth.email_link_failed`, with the reason. While the method is off, or email can’t be sent, e.g. the binding was removed or the sender cleared, nothing is sent and the answer is still the same; `GET /version` stops offering the method then, so only a CMS page loaded before the change asks.
- Whoever asks for a link chooses the page its code goes to, so the link has to lead to the CMS itself, as a sign-in through the Git provider does: a domain listed among the allowed domains as it is, not through a wildcard, and on it, the CMS page an admin last saved the settings from, where a directory and its `index.html`, e.g. `/admin/` and `/admin/index.html`, count as the same page. Another page on the domain could give the code away, e.g. to an analytics service. The CMS sends its page as `cms_page` with every save of the sign-in settings, and the service keeps one page per domain, listed in `cms_pages`. A site used on more than one domain, e.g. its production domain and `localhost`, needs the settings saved once from each; until then, `GET /version` doesn’t offer the method there, and asking for a link fails with `unknown_cms_page`.
- Asking for a link is limited to 5 times an hour per username or email address and 30 times an hour per client, and a user gets at most 10 links a day. Like the limit on wrong passwords, this means someone who keeps asking for a user’s links can stop them from getting one for a while.

Only admins can change a user’s email address, so nobody can send a sign-in link to an address of their own choosing. Anyone who can read a user’s email, though, can sign in as them by asking for a link in their own browser: the email account is as good as a password.

While the method is on, an admin can add a user with only an email address, without a temporary password or an account on the Git provider, by leaving out `prehash` from `POST /v1/users`. They sign in with a link, and never have a password to forget; an admin can still give them one later with **Reset Password**. `GET /v1/users` lists `email` among the sign-in methods of everyone who can get a link.

For a site where everyone signs in by email, set `sign_in_page: 'email'` with `PATCH /v1/settings`. `GET /version` then gives `sign_in_page: 'email'`, and Sveltia CMS shows only the email address field and the button that sends the link, with the password form a click away for admins. It gives `default` while the email link doesn’t work for the page asking, e.g. as email can’t be sent, so the sign-in page always offers a way in.

## Several sites on one Worker

A single Worker can serve several sites, each a _tenant_ with its own users, sessions, settings, GitHub App and data, kept in a storage of its own that no other tenant can reach. The site set up above is the _default_ tenant, served at the root of the Worker. Any other tenant is served under `/t/<ID>`.

Manage the tenants in the setup wizard of the default site’s CMS: choose _Use admin secret_ on its sign-in page, enter the admin secret, and choose **Manage Other Sites** to add a site, copy its URL or delete it. Each tenant’s admins then manage its users on the Administration page of that site’s CMS.

You can also create a tenant with the admin secret from the command line:

```sh
curl -X POST https://sveltia-cms-additions.example.workers.dev/v1/tenants \
  -H "Authorization: Bearer $ADMIN_SECRET" -H 'Content-Type: application/json' \
  -d '{ "id": "acme", "name": "Acme Inc." }'
```

The ID is 1 to 32 lower-case letters, digits and hyphens. The response gives the tenant’s `url`, which is the `base_url` of its CMS configuration:

```yaml
backend:
  name: github
  repo: acme/website
  auth_type: additions
  base_url: https://sveltia-cms-additions.example.workers.dev/t/acme
```

Then run the setup wizard in that site’s CMS, as in step 3: it creates the site’s first admin and its own GitHub App. `GET /v1/tenants` lists the tenants, and `DELETE /v1/tenants/<ID>` deletes one with all its data, which can’t be undone.

The tenants share the admin secret, which unlocks each one’s setup wizard, and the Free plan’s allowances. If you change `ADMIN_SECRET`, open the setup wizard of every tenant with the new secret to re-wrap its data key, as in step 3.

To keep clients apart at the Cloudflare account level as well, deploy a separate Worker for each instead, giving each its own Worker name: the Deploy button asks for it, and from your computer, change `name` in `wrangler.jsonc` before the first deploy.

## Renaming or moving the repository

Renaming the repository doesn’t break anything: the service knows it by its ID, and picks up the new name, which **GitHub** in Administration then shows. Change `repo` in the CMS configuration to the new name as well; GitHub redirects the old one only until another repository takes it.

Moving the repository to another owner takes it out of the GitHub App’s installation. Install the app for the new owner, with the repository selected, then run the setup wizard again to record the installation.

## Updating

Dependabot opens a pull request in your copy of the repository when a new version is released. Merge it, and Workers Builds deploys the update. You can also change the version of `@sveltia/cms-additions` in its `package.json`; run `pnpm install` afterwards and commit `pnpm-lock.yaml` along with it, as the build installs exactly what the lockfile lists. Don’t change `wrangler.jsonc` unless the release notes ask you to, apart from adding the email binding (see [Signing in with a link sent by email](#signing-in-with-a-link-sent-by-email)).

Each site’s database is migrated to the new version on its first request after the update; there is nothing to run. Within a major version, an update only adds to the database, so going back to the previous release keeps working, with one exception: a data key created or replaced by this release, i.e. on a new site, or by a re-key or a rotation, uses a format bound to the site, which an older release can’t unlock and reports as locked. Don’t choose **Start Over** on the older release in that state, as it discards the stored secrets; update again instead.
