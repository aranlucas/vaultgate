import { fail, ok, type Result } from '../result.ts';

import { type DynamicRegistrationOptions, registerDynamicClient } from './clients/dynamic.ts';
import { auditPrefix } from './credentials.ts';
import { OAuthError, respondRateLimited, respondWithOAuthError } from './errors.ts';

import type { RateLimiter } from '../net/rate-limit.ts';
import type { OAuthAuditSink } from './audit.ts';
import type { ClientIpResolver, OAuthHandler } from './request-context.ts';

/**
 * OAUTH-11: 16 KiB body cap.
 */
const MAX_BODY_BYTES = 16 * 1024;

export interface RegistrationDependencies extends DynamicRegistrationOptions {
  readonly audit: OAuthAuditSink;
  /**
  10 per hour per ip (OAUTH-11).
  */
  readonly rateLimiter: RateLimiter;
  readonly clientIp: ClientIpResolver;
}

function isJsonContentType(request: Request): boolean {
  const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  return type === 'application/json';
}

async function readJsonBody(request: Request): Promise<Result<unknown, OAuthError>> {
  if (!isJsonContentType(request)) {
    return fail(new OAuthError('invalid_client_metadata', 'the body must be application/json'));
  }
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) {
    return fail(new OAuthError('invalid_client_metadata', 'the request body is too large'));
  }
  try {
    return ok(JSON.parse(text) as unknown);
  } catch {
    return fail(new OAuthError('invalid_client_metadata', 'the body is not valid JSON'));
  }
}

/**
 * `POST /oauth/register` (RFC 7591, OAUTH-5, OAUTH-11).
 */
export function createRegisterHandler(dependencies: RegistrationDependencies): OAuthHandler {
  return async (context) => {
    const ip = dependencies.clientIp(context);
    const limit = dependencies.rateLimiter.take(ip);
    if (!limit.allowed) {
      return respondRateLimited(context, limit.retryAfterSeconds);
    }
    const body = await readJsonBody(context.req.raw);
    if (!body.ok) {
      return respondWithOAuthError(context, body.error);
    }
    const registered = registerDynamicClient(body.value, dependencies);
    if (!registered.ok) {
      return respondWithOAuthError(context, registered.error);
    }
    dependencies.audit.record({
      category: 'oauth',
      action: 'client_registered',
      outcome: 'ok',
      clientId: registered.value.client_id,
      tokenPrefix: auditPrefix(registered.value.client_id),
      requestId: context.req.header('x-request-id'),
      ip,
      details: { redirectUris: registered.value.redirect_uris },
    });
    context.header('Cache-Control', 'no-store');
    return context.json(registered.value, 201);
  };
}
