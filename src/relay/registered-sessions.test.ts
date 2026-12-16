// cspell:words internalinfra
import { describe, expect, it, vi } from 'vitest';

import { fileRegistrations } from '../auth/relay-registration.ts';
import {
  PEER,
  RELAY_HOST,
  RELAY_ID,
  relayGet,
  relayHarness,
  relayStatus,
  SCOPED_COLLECTION,
  summary,
} from '../test-support/relay-fixtures.ts';

import { isInScope, createScope } from './scope.ts';

const registration = {
  nodeId: PEER.nodeId,
  sessionId: 'fleet-session-registered',
  expiresAt: Date.parse('2026-10-14T13:00:00Z'),
  collections: [],
  items: [RELAY_ID.database],
  mcpScopes: ['actions:code'],
};

function policy(mode: 'log-only' | 'enforce' = 'enforce', records: unknown[] = [registration]) {
  return fileRegistrations(mode, '/trusted/registrations.json', () =>
    JSON.stringify({ version: 1, registrations: records }),
  );
}

describe('registered relay sessions', () => {
  it('RELAY-19 refuses a foreign tag:internalinfra node with the same tag, name and address but another stable id', async () => {
    const harness = relayHarness({
      tags: ['tag:internalinfra'],
      registrations: policy(),
      whoIs: () =>
        Promise.resolve({
          ...PEER,
          nodeId: 'n-foreign',
          tags: ['tag:internalinfra'],
        }),
    });
    const reveal = vi.spyOn(harness.vault, 'getSecret');
    expect(await relayStatus(harness, `/object/password/${RELAY_ID.database}`)).toBe(403);
    expect(reveal).not.toHaveBeenCalled();
    expect(harness.audit.events).toContainEqual(
      expect.objectContaining({
        action: 'relay.denied',
        details: { reason: 'unregistered', node: PEER.node },
      }),
    );
    expect(harness.logged()).toContain('relay refused');
  });

  it('RELAY-19 refuses expired, missing-id and unavailable registrations before the vault is touched', async () => {
    const cases = [
      { registrations: policy('enforce', [{ ...registration, expiresAt: 1 }]) },
      { registrations: policy(), whoIs: () => Promise.resolve({ ...PEER, nodeId: undefined }) },
      { registrations: fileRegistrations('enforce', undefined) },
    ];
    for (const options of cases) {
      const harness = relayHarness(options);
      const status = vi.spyOn(harness.vault, 'status');
      expect(await relayStatus(harness, '/status')).toBe(403);
      expect(status).not.toHaveBeenCalled();
    }
  });

  it('RELAY-20 intersects global and registered scopes on scalar, item and metadata routes', async () => {
    const harness = relayHarness({ registrations: policy() });
    expect(await relayStatus(harness, `/object/password/${RELAY_ID.database}`)).toBe(200);
    for (const path of [
      `/object/password/${RELAY_ID.note}`,
      `/object/item/${RELAY_ID.note}`,
      `/metadata/object/item/${RELAY_ID.note}`,
    ]) {
      const response = await relayGet(harness, path);
      expect(response.status).toBe(404);
    }
    for (const path of [
      '/list/object/items?search=Deploy',
      '/metadata/list/object/items?search=Deploy',
    ]) {
      const response = await relayGet(harness, path);
      expect(await response.json()).toMatchObject({ success: true, data: { data: [] } });
    }
    const outside = relayHarness({
      registrations: policy('enforce', [{ ...registration, items: [RELAY_ID.outside] }]),
    });
    expect(await relayStatus(outside, `/object/password/${RELAY_ID.outside}`)).toBe(404);
  });

  it('RELAY-19 log-only preserves live-session access and logs what enforcement would refuse', async () => {
    const harness = relayHarness({ registrations: policy('log-only', []) });
    expect(await relayStatus(harness, `/object/password/${RELAY_ID.note}`)).toBe(200);
    expect(harness.audit.events).toContainEqual(
      expect.objectContaining({
        action: 'relay.registration_would_deny',
        details: { reason: 'unregistered', node: PEER.node },
      }),
    );
    expect(harness.logged()).toContain('relay registration alert');
  });

  it('RELAY-20 applies registered collection grants and a live scope narrowing on the next read', async () => {
    let record = { ...registration, collections: [SCOPED_COLLECTION], items: [] as string[] };
    const registrations = fileRegistrations('enforce', '/trusted/registry.json', () =>
      JSON.stringify({ version: 1, registrations: [record] }),
    );
    const harness = relayHarness({ registrations });
    expect(await relayStatus(harness, `/object/password/${RELAY_ID.database}`)).toBe(200);
    record = { ...record, collections: [], items: [RELAY_ID.note] };
    expect(await relayStatus(harness, `/object/password/${RELAY_ID.database}`)).toBe(404);
    expect(await relayStatus(harness, `/object/notes/${RELAY_ID.note}`)).toBe(200);
    expect(harness.audit.events).toContainEqual(
      expect.objectContaining({
        action: 'relay.secret',
        details: { node: PEER.node, nodeId: PEER.nodeId, sessionId: registration.sessionId },
      }),
    );
  });

  it('RELAY-20 never serves tailnet-control credentials even through an explicit id or all-items scope', () => {
    for (const name of [
      'Tailscale Admin Key',
      'Claude Code - Tailscale',
      'Tailnet OAuth control',
    ]) {
      expect(
        isInScope(createScope([], [RELAY_ID.database], true), summary(RELAY_ID.database, name)),
      ).toBe(false);
    }
  });

  it('RELAY-21 forwards only the server registration to the issuer and refuses unregistered token requests', async () => {
    const issue = vi.fn(() => ({ clientId: 'client', tokenId: 'prefix', token: {} }));
    const harness = relayHarness({ registrations: policy(), issueMcpToken: issue });
    const post = (app: typeof harness.app) =>
      app.request('/mcp/token', { method: 'POST', headers: { host: RELAY_HOST } });
    const accepted = await post(harness.app);
    expect(accepted.status).toBe(200);
    expect(issue).toHaveBeenCalledWith(expect.objectContaining({ registration }));
    const foreign = relayHarness({ registrations: policy('enforce', []), issueMcpToken: issue });
    const refused = await post(foreign.app);
    expect(refused.status).toBe(403);
    expect(issue).toHaveBeenCalledTimes(1);
  });
});
