import { canEdit } from '../../core/auth/options.js';

/**
 * The two credentials of a provider that keeps one for each kind of access, e.g. GitLab’s tokens or
 * Gitea’s bot accounts: one that can write, for editors and admins, and one that can only read,
 * for viewers.
 */

/**
 * Get the credential whose access a role gets. An unknown role counts as a viewer’s.
 * @param {string} role Role.
 * @returns {'editor' | 'viewer'} Credential.
 */
export const getBot = (role) => (canEdit(role) ? 'editor' : 'viewer');

/**
 * Get the permissions of a role’s tokens.
 * @param {string} role Role.
 * @returns {Record<string, string>} Permissions.
 */
export const getBotPermissions = (role) => ({
  contents: getBot(role) === 'editor' ? 'write' : 'read',
});
