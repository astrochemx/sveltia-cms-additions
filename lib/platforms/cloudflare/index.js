import { getClientKey } from '../../core/admin-secret.js';
import { errorResponse } from '../../core/http/errors.js';
import { addSecurityHeaders } from '../../core/http/security-headers.js';

import { AdditionsDurableObject } from './durable-object.js';
import { createOperatorApp } from './operator.js';
import { createRateLimits, UNKNOWN_TENANT_HEADER, UNKNOWN_TENANT_LIMIT } from './rate-limits.js';
import { BASE_URL_HEADER, getTenantObject, resolveTenant, TENANT_HEADER } from './tenants.js';

const operatorApp = createOperatorApp();

/** Rate limits counted in the registry, as the Worker has no storage of its own. */
const registryRateLimits = createRateLimits();

/**
 * Answer a request for a tenant that doesn’t exist, limiting how many a client can make, across
 * every tenant ID. Requests for tenants that exist are never counted or refused.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @returns {Promise<Response>} Response: 404, or 429 once the client has reached the limit.
 */
const answerUnknownTenant = async (request, env) => {
  const clientKey = getClientKey(request.headers.get('cf-connecting-ip') ?? undefined);

  const { allowed, retryAfter } = await registryRateLimits.consume(
    env,
    `unknown_tenant:${clientKey}`,
    UNKNOWN_TENANT_LIMIT,
  );

  return allowed
    ? errorResponse(404, 'tenant_not_found', 'There is no such site.')
    : errorResponse(429, 'too_many_attempts', 'Too many attempts. Try again later.', {
        'Retry-After': String(retryAfter),
      });
};

/**
 * Route a request: the operator API to the Worker itself, and anything else to the Durable Object
 * of the tenant it’s for, where the app runs with the tenant’s own database. A single-site
 * deployment only has the default tenant, served at the root; any other tenant is served under
 * `/t/<tenant ID>`, which the CMS configuration’s `base_url` includes.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @param {ExecutionContext} ctx Context.
 * @returns {Promise<Response>} Response.
 */
const route = async (request, env, ctx) => {
  const url = new URL(request.url);

  if (url.pathname === '/v1/tenants' || url.pathname.startsWith('/v1/tenants/')) {
    return operatorApp.fetch(request, env, ctx);
  }

  const tenantRoute = resolveTenant(url);

  if (!tenantRoute) {
    return errorResponse(404, 'tenant_not_found', 'There is no such site.');
  }

  const target = new URL(url);

  target.pathname = tenantRoute.path;

  const forwarded = new Request(target, request);

  // Overwrite whatever the client sent: the Durable Object trusts these
  forwarded.headers.set(TENANT_HEADER, tenantRoute.tenant);
  forwarded.headers.set(BASE_URL_HEADER, `${url.origin}${tenantRoute.basePath}`);

  const response = await getTenantObject(env, tenantRoute.tenant).fetch(forwarded);

  return response.headers.has(UNKNOWN_TENANT_HEADER) ? answerUnknownTenant(request, env) : response;
};

/**
 * Answer a request, adding the security headers to whatever answers it, as the operator API and
 * the errors made before an app is reached don’t go through the app’s middleware.
 * @param {Request} request Request.
 * @param {Record<string, any>} env Bindings.
 * @param {ExecutionContext} ctx Context.
 * @returns {Promise<Response>} Response.
 */
const fetch = async (request, env, ctx) =>
  addSecurityHeaders(request, await route(request, env, ctx));

export default { fetch };

export { AdditionsDurableObject };
