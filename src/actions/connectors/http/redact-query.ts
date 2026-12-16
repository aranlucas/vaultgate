/**
 * Response-issued credentials are not in the engine's injected-value table.
 * Redact configured query values before ACT-51 scrubbing and ACT-52 capping.
 * Matching query assignments conservatively also covers relative URLs.
 */
const MARKER = '[redacted:query]';
const TEXT_ASSIGNMENT = /(\?|&(?:amp;)?)([^?&#=\s"<>]+)=[^&#\s"<>]*/gu;
const JSON_ASSIGNMENT = /(\?|&(?:amp;)?)([^?&#=\s<>]+)=[^&#\s<>]*/gu;
const JSON_STRING = /"(?:[^"\\]|\\.)*"/gu;

function redactText(text: string, names: ReadonlySet<string>, assignment: RegExp): string {
  return text.replaceAll(assignment, (whole: string, separator: string, name: string) => {
    const query = new URLSearchParams(`${name}=`);
    for (const [key] of query) {
      if (names.has(key)) {
        return `${separator}${name}=${MARKER}`;
      }
    }
    return whole;
  });
}

/**
 * Visible header values are text, never JSON documents. Retain the empty
 * policy's exact value and mask query assignments without interpreting it.
 */
export function redactQueryText(text: string, parameters: readonly string[]): string {
  return parameters.length === 0 ? text : redactText(text, new Set(parameters), TEXT_ASSIGNMENT);
}

/**
 * JSON strings are decoded individually, so escaped names, separators and
 * nested URLs cannot bypass redaction, and unrelated formatting stays intact.
 * Malformed or capped JSON is withheld: an unfinished escape is unsafe to
 * interpret as plain text. No parsing or rewriting happens without a policy.
 */
export function redactQuery(
  raw: Buffer,
  contentType: string | null,
  parameters: readonly string[],
): Buffer {
  if (parameters.length === 0) {
    return raw;
  }
  const text = raw.toString('utf8');
  const names = new Set(parameters);
  const media = contentType?.split(';', 1)[0]?.trim().toLowerCase();
  const isJson = media === 'application/json' || media?.endsWith('+json') === true;
  if (!isJson && !/^\s*[[{"]/u.test(text)) {
    return Buffer.from(redactText(text, names, TEXT_ASSIGNMENT));
  }
  try {
    JSON.parse(text);
  } catch {
    return Buffer.from(MARKER);
  }
  return Buffer.from(
    text.replaceAll(JSON_STRING, (encoded) => {
      const decoded = JSON.parse(encoded) as string;
      const redacted = redactText(decoded, names, JSON_ASSIGNMENT);
      return redacted === decoded ? encoded : JSON.stringify(redacted);
    }),
  );
}
