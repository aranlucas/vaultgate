/**
 * What comes back from the destination (ACT-21) and what a failure to reach
 * it means (§13.16): the visible headers, the body as text or base64, the
 * byte count and the cut at the output limit, and the mapping of transport
 * errors to `timeout`, `tls_error` and `connection_failed`. A non-2xx
 * status, 401 included, is a result, never an error.
 */
import { isUtf8 } from 'node:buffer';

import { isTlsErrorCode } from '../../../net/tls-error.ts';
import { ActionError } from '../../errors.ts';

import { redactQuery, redactQueryText } from './redact-query.ts';

import type { HttpPolicy } from './schemas.ts';
import type { ConnectorOutput } from '../connector.ts';

const TEXT_MEDIA_TYPES: ReadonlySet<string> = new Set([
  'application/json',
  'application/xml',
  'application/javascript',
  'application/x-www-form-urlencoded',
]);

/**
 * The rule for `body` (ACT-21): text when the media type is textual (`text/*`,
 * JSON, XML, JavaScript, form-encoded, or none) and the bytes are valid UTF-8;
 * base64 with `body_encoding` otherwise.
 */
function isText(contentType: string | null, bytes: Buffer): boolean {
  if (contentType === null) {
    return isUtf8(bytes);
  }
  const semicolon = contentType.indexOf(';');
  const media = (semicolon === -1 ? contentType : contentType.slice(0, semicolon))
    .trim()
    .toLowerCase();
  const isTextual =
    media.startsWith('text/') ||
    TEXT_MEDIA_TYPES.has(media) ||
    media.endsWith('+json') ||
    media.endsWith('+xml');
  return isTextual && isUtf8(bytes);
}

function visibleHeaders(headers: Headers, policy: HttpPolicy): Record<string, string> {
  return Object.fromEntries(
    policy.response_headers.flatMap((name) => {
      const value = headers.get(name);
      return value === null
        ? []
        : [[name, redactQueryText(value, policy.redact_query_params)] as const];
    }),
  );
}

/**
 * ACT-52 may cut a UTF-8 sequence at the capture boundary. A textual prefix
 * with at most three trailing bytes missing cannot safely bypass redaction
 * as binary. Withhold that ambiguous capped body; genuine binary media types
 * keep the existing base64 route.
 */
function isCutText(contentType: string | null, raw: Buffer, policy: HttpPolicy): boolean {
  return (
    policy.redact_query_params.length > 0 &&
    raw.length > policy.max_output_bytes &&
    [1, 2, 3].some((tail) => isText(contentType, raw.subarray(0, -tail)))
  );
}

/**
 * The connector output before the engine scrubs it. The body goes to
 * `captured` after optional query-value redaction for text; the engine
 * scrubs it, cuts it at the limit and sets `truncated` (ACT-52). A body that
 * is not text is named in `base64`, so the engine encodes it after scrubbing
 * its bytes and what the agent receives still decodes. Encoding here would
 * hand the agent the credential: base64 is positional, so no variant of the
 * value matches the base64 of a buffer that merely contains it (ACT-51).
 */
export function toOutput(response: Response, raw: Buffer, policy: HttpPolicy): ConnectorOutput {
  const result = {
    status: response.status,
    headers: visibleHeaders(response.headers, policy),
    bytes: raw.length,
  };
  if (
    !isText(response.headers.get('content-type'), raw) &&
    isCutText(response.headers.get('content-type'), raw, policy)
  ) {
    return {
      result: { ...result, truncated: true },
      captured: { body: Buffer.from('[redacted:query]') },
    };
  }
  if (isText(response.headers.get('content-type'), raw)) {
    return {
      result: {
        ...result,
        ...(policy.redact_query_params.length > 0 &&
          raw.length > policy.max_output_bytes && { truncated: true }),
      },
      captured: {
        body: redactQuery(raw, response.headers.get('content-type'), policy.redact_query_params),
      },
    };
  }
  return {
    result: { ...result, body_encoding: 'base64' },
    captured: { body: raw },
    base64: ['body'],
  };
}

function errorCode(error: unknown): string {
  if (error instanceof Error) {
    return 'code' in error && typeof error.code === 'string' ? error.code : error.name;
  }
  return 'unknown';
}

/**
 * ACT-59: an abort is the policy timeout; ACT-57: a certificate or TLS
 * failure is `tls_error`; anything else is `connection_failed`. The detail
 * names the error code only, never an address (ACT-74).
 */
export function transportFailure(error: unknown, signal: AbortSignal): ActionError {
  const code = errorCode(error);
  if (code === 'AbortError' || signal.aborted) {
    return new ActionError('timeout');
  }
  return new ActionError(isTlsErrorCode(code) ? 'tls_error' : 'connection_failed', {
    reason: code,
  });
}
