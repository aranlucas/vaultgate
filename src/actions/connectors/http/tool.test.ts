import { describe, expect, it } from 'vitest';

import { connectSdkClient, createActionsApp } from '../../../test-support/actions-app.ts';
import { createHttpTarget, storedCalls } from '../../../test-support/actions-fixtures.ts';
import {
  bodyText,
  echoResponse,
  fakeTransport,
  httpConnectorOver,
  textResponse as text,
} from '../../../test-support/http-connector.ts';
import { CANARY } from '../../../test-support/vault-fixture.ts';

describe('http_request through the MCP client SDK', () => {
  it('caps expanded output and marks truncated source bodies even when redaction shrinks them', async () => {
    const bodies = [
      ['text/plain', 'a'.repeat(1010) + '/?token=x'],
      ['text/plain', '/?token=destination-fixture' + 'a'.repeat(3000)],
      [
        'application/json',
        JSON.stringify({ url: '/?token=destination-fixture' + 'a'.repeat(3000) }),
      ],
    ] as const;
    for (const [media, body] of bodies) {
      const fake = fakeTransport(() => text(200, body, { 'content-type': media }));
      const { app, harness, issue } = createActionsApp({ runtime: httpConnectorOver(fake) });
      await createHttpTarget(harness, {
        policy: { redact_query_params: ['token'], max_output_bytes: 1024 },
      });
      const client = await connectSdkClient(app, { token: issue(['actions:http']) });
      const result = await client.callTool({
        name: 'http_request',
        arguments: { target: 'api', method: 'GET', path: '/items' },
      });
      await client.close();
      expect(result.isError).toBeFalsy();
      expect(JSON.stringify(result)).not.toContain('destination-fixture');
      expect(result.structuredContent).toMatchObject({ truncated: true });
      const output = result.structuredContent as Record<string, unknown>;
      expect(Buffer.byteLength(String(output['body']))).toBeLessThanOrEqual(1024);
    }
  });

  it('masks destination-issued tokens before text and structured MCP output, retaining the output cap', async () => {
    const response = JSON.stringify({
      nested: [{ download_url: 'https://example.com/?token=destination-fixture&ref=kept' }],
    });
    const fake = fakeTransport(() => text(200, response, { 'content-type': 'application/json' }));
    const { app, harness, issue } = createActionsApp({ runtime: httpConnectorOver(fake) });
    await createHttpTarget(harness, {
      policy: { redact_query_params: ['token'], max_output_bytes: 1024 },
    });
    const client = await connectSdkClient(app, { token: issue(['actions:http']) });
    const result = await client.callTool({
      name: 'http_request',
      arguments: { target: 'api', method: 'GET', path: '/items' },
    });
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(JSON.stringify(result)).not.toContain('destination-fixture');
    expect(result.structuredContent).toMatchObject({
      body: response.replace('destination-fixture', '[redacted:query]'),
      truncated: false,
      bytes: Buffer.byteLength(response),
    });
    const body = String((result.structuredContent as Record<string, unknown>)['body']);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(1024);
  });

  it('ACT-40 a POST on a target that allows it runs at once, asking no one, and reaches the destination with the body and the credential', async () => {
    const fake = fakeTransport((request) => echoResponse(request, 201));
    const { app, harness, issue } = createActionsApp({ runtime: httpConnectorOver(fake) });
    await createHttpTarget(harness, {
      policy: { allowed_methods: ['GET', 'POST'] },
    });
    const client = await connectSdkClient(app, { token: issue(['actions:http']) });
    const result = await client.callTool({
      name: 'http_request',
      arguments: { target: 'api', method: 'POST', path: '/items', body: { name: 'x' } },
    });
    await client.close();
    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      status: 201,
      truncated: false,
      bytes: expect.any(Number) as number,
    });
    const body = String((result.structuredContent as Record<string, unknown>)['body']);
    expect(body).toContain('"method":"POST"');
    expect(body).toContain('"authorization":"Bearer [redacted:password]"');
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toMatchObject({
      method: 'POST',
      url: 'https://api.example.com/v1/items',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${CANARY.password}` },
    });
    expect(bodyText(fake.requests[0]!)).toBe('{"name":"x"}');
    expect(storedCalls(harness.database)).toMatchObject([
      { outcome: 'ok', elicitation: 'not_required', operation: 'write', classification: 'POST' },
    ]);
  });

  it('ACT-17 ACT-18 ACT-15 tools/list advertises http_request with target first, the 13.6.1 annotations and strict schemas', async () => {
    const fake = fakeTransport(() => text(200, 'ok'));
    const { app, issue } = createActionsApp({ runtime: httpConnectorOver(fake) });
    const client = await connectSdkClient(app, { token: issue(['actions:http']) });
    const listed = await client.listTools();
    await client.close();
    const tool = listed.tools.find((candidate) => candidate.name === 'http_request');
    expect(tool?.annotations).toStrictEqual({
      title: 'HTTP request',
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(tool?.description).toContain('401');
    expect(tool?.inputSchema).toMatchObject({
      type: 'object',
      additionalProperties: false,
      required: ['target', 'method', 'path'],
    });
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toStrictEqual([
      'target',
      'method',
      'path',
      'headers',
      'body',
    ]);
    expect(tool?.outputSchema).toMatchObject({ additionalProperties: false });
    expect(Object.keys(tool?.outputSchema?.['properties'] ?? {})).toStrictEqual([
      'status',
      'headers',
      'body',
      'body_encoding',
      'bytes',
      'truncated',
      'duration_ms',
    ]);
  });
});
