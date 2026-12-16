// cspell:ignore oken
import { describe, expect, it } from 'vitest';

import { redactQuery } from './redact-query.ts';
import { toOutput } from './response.ts';
import { httpPolicySchema } from './schemas.ts';

const POLICY = httpPolicySchema.parse({ allowed_paths: ['/**'], redact_query_params: ['token'] });

describe('response query redaction', () => {
  it('masks HTML and XML ampersand entities while keeping separators and other parameters unchanged', () => {
    const text =
      '<a href="https://example.com/?ref=keep&amp;token=fixture&amp;sig=second&amp;%74oken=third&amp;other=end">link</a>';
    const expected =
      '<a href="https://example.com/?ref=keep&amp;token=[redacted:query]&amp;sig=[redacted:query]&amp;%74oken=[redacted:query]&amp;other=end">link</a>';
    for (const type of ['text/html', 'application/xml']) {
      expect(redactQuery(Buffer.from(text), type, ['token', 'sig']).toString()).toBe(expected);
    }
    const json = Buffer.from(JSON.stringify({ nested: [{ markup: text }] }));
    expect(redactQuery(json, 'application/json', ['token', 'sig']).toString()).toBe(
      JSON.stringify({ nested: [{ markup: expected }] }),
    );
  });

  it('masks configured names in every visible header, including Location redirect signatures', () => {
    const location = 'https://download.example.com/logs?ref=keep&sig=fixture&token=second#part';
    const response = new Response(null, {
      status: 302,
      headers: { location, 'x-hidden': '/?sig=hidden', 'x-note': '[opaque]?token=note&ref=keep' },
    });
    const policy = httpPolicySchema.parse({
      ...POLICY,
      redact_query_params: ['token', 'sig'],
      response_headers: ['location', 'x-note'],
    });
    const output = toOutput(response, Buffer.alloc(0), policy);
    expect(output.result['headers']).toStrictEqual({
      location:
        'https://download.example.com/logs?ref=keep&sig=[redacted:query]&token=[redacted:query]#part',
      'x-note': '[opaque]?token=[redacted:query]&ref=keep',
    });
    const defaultPolicy = httpPolicySchema.parse({ allowed_paths: ['/**'] });
    expect(toOutput(response, Buffer.alloc(0), defaultPolicy).result['headers']).toStrictEqual({
      location,
    });
  });

  it('preserves the default body and unselected query parameters byte for byte', () => {
    const raw = Buffer.from('https://example.com/?token=fixture&other=kept');
    expect(redactQuery(raw, 'text/plain', [])).toBe(raw);
    expect(redactQuery(raw, 'text/plain', ['key']).toString()).toBe(raw.toString());
    expect(redactQuery(Buffer.from(''), null, ['token']).toString()).toBe('');
  });

  it('masks every occurrence, repeated and percent-encoded names, and several URLs in plain text', () => {
    const raw = Buffer.from(
      'first https://example.com/?token=fixture&other=keep%20me#part\n' +
        'second /relative?other=ok&%74oken=second&token=third\n' +
        'third https://example.com/?TOKEN=case-sensitive&key=short&token=',
    );
    expect(redactQuery(raw, 'text/plain', ['token', 'key']).toString()).toBe(
      'first https://example.com/?token=[redacted:query]&other=keep%20me#part\n' +
        'second /relative?other=ok&%74oken=[redacted:query]&token=[redacted:query]\n' +
        'third https://example.com/?TOKEN=case-sensitive&key=[redacted:query]&token=[redacted:query]',
    );
    // An unusual key has no regular-expression meaning.
    expect(redactQuery(Buffer.from('/?a.b=fixture&aXb=kept'), null, ['a.b']).toString()).toBe(
      '/?a.b=[redacted:query]&aXb=kept',
    );
  });

  it('decodes nested JSON strings and escaped query separators, names and URLs, including keys', () => {
    const raw = Buffer.from(
      String.raw`{ "nested": [{"download_url":"https:\/\/example.com/?\u0074oken=fixture\u0026ref=keep"}],` +
        String.raw` "other":"unchanged\u0020escape", "https://example.com/?token=key":null }`,
    );
    const masked = redactQuery(raw, 'Application/Problem+JSON; charset=utf-8', [
      'token',
    ]).toString();
    expect(JSON.parse(masked)).toStrictEqual({
      nested: [{ download_url: 'https://example.com/?token=[redacted:query]&ref=keep' }],
      other: 'unchanged escape',
      'https://example.com/?token=[redacted:query]': null,
    });
    expect(masked).toContain(String.raw`"other":"unchanged\u0020escape"`);
    expect(masked).not.toContain('fixture');
    expect(redactQuery(raw, null, ['token']).toString()).toBe(masked);
    expect(redactQuery(Buffer.from('42'), 'application/json', ['token']).toString()).toBe('42');
    expect(redactQuery(Buffer.from('"/?token=fixture"'), null, ['token']).toString()).toBe(
      '"/?token=[redacted:query]"',
    );
  });

  it('withholds malformed or capped JSON rather than leaking an unfinished escaped token', () => {
    for (const raw of [String.raw`{"url":"/?\u0074oken=fixture`, '["/?token=fixture', 'invalid']) {
      expect(redactQuery(Buffer.from(raw), 'application/json', ['token']).toString()).toBe(
        '[redacted:query]',
      );
    }
  });

  it('masks apostrophes in URL query values and quote characters inside decoded JSON strings', () => {
    const url = 'https://example.com/?token=first\'second"third&ref=kept';
    const raw = Buffer.from(JSON.stringify({ url }));
    expect(redactQuery(raw, 'application/json', ['token']).toString()).toBe(
      JSON.stringify({ url: 'https://example.com/?token=[redacted:query]&ref=kept' }),
    );
    expect(
      redactQuery(Buffer.from("/?token=first'second&ref=kept"), 'text/plain', ['token']).toString(),
    ).toBe('/?token=[redacted:query]&ref=kept');
  });

  it('withholds capped textual bodies split inside UTF-8 instead of leaking a token through base64', () => {
    for (const contentType of ['application/json', 'text/plain', null]) {
      for (const end of [
        Buffer.from([0xc3]),
        Buffer.from([0xe2, 0x82]),
        Buffer.from([0xf0, 0x9f, 0x98]),
      ]) {
        const raw = Buffer.concat([Buffer.from('/?token=fixture ' + 'a'.repeat(1100)), end]);
        const policy = httpPolicySchema.parse({ ...POLICY, max_output_bytes: 1024 });
        const response = new Response(null, {
          headers: contentType === null ? {} : { 'content-type': contentType },
        });
        const output = toOutput(response, raw, policy);
        expect(output.captured['body']?.toString()).toBe('[redacted:query]');
        expect(output.base64).toBeUndefined();
        expect(output.result).toMatchObject({ bytes: raw.length, truncated: true });
      }
    }
  });

  it('leaves binary bodies untouched even when they contain selected query assignments', () => {
    for (const [type, raw] of [
      ['application/octet-stream', Buffer.from('https://example.com/?token=fixture')],
      [
        'application/octet-stream',
        Buffer.from('https://example.com/?token=' + 'x'.repeat(300_000)),
      ],
      ['text/plain', Buffer.from([0xff, ...Buffer.from('/?token=fixture')])],
    ] as const) {
      const output = toOutput(
        new Response(null, { headers: { 'content-type': type } }),
        raw,
        POLICY,
      );
      expect(output.captured['body']).toBe(raw);
      expect(output.base64).toStrictEqual(['body']);
      expect(output.result).toMatchObject({ body_encoding: 'base64', bytes: raw.length });
    }
  });

  it('keeps the source byte count and truncation after a long token shrinks below the cap', () => {
    const raw = Buffer.from('https://example.com/?token=' + 'x'.repeat(2000));
    const policy = httpPolicySchema.parse({ ...POLICY, max_output_bytes: 1024 });
    const output = toOutput(new Response(null), raw, policy);
    expect(output.captured['body']?.toString()).toBe('https://example.com/?token=[redacted:query]');
    expect(output.result).toMatchObject({ bytes: raw.length, truncated: true });
    const small = toOutput(new Response(null), Buffer.from('/?token=x'), policy);
    expect(small.result).not.toHaveProperty('truncated');
  });

  it('validates a bounded list of non-empty parameter names', () => {
    expect(POLICY.redact_query_params).toStrictEqual(['token']);
    for (const redact_query_parameters of [
      [''],
      ['x'.repeat(257)],
      Array.from({ length: 101 }, () => 'x'),
    ]) {
      expect(
        httpPolicySchema.safeParse({
          allowed_paths: ['/**'],
          redact_query_params: redact_query_parameters,
        }).success,
      ).toBe(false);
    }
  });
});
