import { describe, expect, it, vi } from 'vitest';

import {
  relayGet,
  relayHarness,
  RELAY_ID,
  RELAY_SECRET,
  relayText,
  SCOPED_COLLECTION,
} from '../test-support/relay-fixtures.ts';

async function json(response: Response): Promise<unknown> {
  return response.json();
}

const DATABASE_METADATA = {
  object: 'item',
  id: RELAY_ID.database,
  organizationId: '5d0c7a1e-0000-4000-8000-00000000e001',
  folderId: null,
  type: 1,
  reprompt: 0,
  name: 'Reporting database',
  notes: null,
  favorite: false,
  fields: [
    { name: 'Host', value: 'db.internal', type: 0, linkedId: null },
    { name: 'Api key', value: null, type: 1, linkedId: null },
    { name: 'Read only', value: 'true', type: 2, linkedId: null },
    { name: 'Linked user', value: null, type: 3, linkedId: null },
  ],
  login: {
    uris: [{ match: null, uri: 'postgres://db.internal:5432/reporting' }],
    username: 'report_reader',
    password: null,
    totp: null,
    passwordRevisionDate: null,
    fido2Credentials: [],
  },
  collectionIds: [SCOPED_COLLECTION],
  revisionDate: '2026-10-01T09:00:00.000Z',
  deletedDate: null,
  passwordHistory: null,
};

describe('relay metadata routes', () => {
  it('RELAY-18 answers an item by id as RELAY-7 shapes it, with every secret null', async () => {
    const harness = relayHarness();
    const response = await relayGet(harness, `/metadata/object/item/${RELAY_ID.database}`);
    expect(response.status).toBe(200);
    expect(await json(response)).toStrictEqual({ success: true, data: DATABASE_METADATA });
    expect(harness.audit.events).toStrictEqual([
      {
        category: 'relay',
        action: 'relay.item_metadata',
        outcome: 'ok',
        itemId: RELAY_ID.database,
        field: undefined,
        ip: '100.64.0.20',
        details: { node: 'sandbox-1.example.ts.net' },
      },
    ]);
  });

  it('RELAY-18 answers a search as the list route does, with every secret null', async () => {
    const harness = relayHarness();
    const response = await relayGet(harness, '/metadata/list/object/items?search=Reporting');
    expect(await json(response)).toStrictEqual({
      success: true,
      data: { object: 'list', data: [DATABASE_METADATA] },
    });
    const note = await relayGet(harness, '/metadata/list/object/items?search=Deploy');
    const { data } = (await json(note)) as { data: { data: Record<string, unknown>[] } };
    expect(data.data.map((item) => [item['id'], item['notes'], item['secureNote']])).toStrictEqual([
      [RELAY_ID.note, null, { type: 0 }],
    ]);
    expect(harness.audit.events.map((event) => [event.action, event.itemId])).toStrictEqual([
      ['relay.list_metadata', RELAY_ID.database],
      ['relay.list_metadata', RELAY_ID.note],
    ]);
  });

  it('RELAY-18 never reads a secret, on either route', async () => {
    const harness = relayHarness();
    const getSecret = vi.spyOn(harness.vault, 'getSecret');
    const bodies = await Promise.all(
      [
        `/metadata/object/item/${RELAY_ID.database}`,
        '/metadata/object/item/Deploy%20key',
        '/metadata/object/item/MAILER',
        '/metadata/list/object/items?search=database',
        '/metadata/list/object/items?search=Mail',
      ].map(async (path) => relayText(harness, path)),
    );
    expect(getSecret).not.toHaveBeenCalled();
    for (const secret of Object.values(RELAY_SECRET)) {
      expect(bodies.join('\n')).not.toContain(secret);
      expect(harness.logged()).not.toContain(secret);
      expect(JSON.stringify(harness.audit.events)).not.toContain(secret);
    }
  });

  it('RELAY-18 keeps the scope, lookup and list rules of RELAY-4 and RELAY-6', async () => {
    const harness = relayHarness();
    for (const term of [RELAY_ID.outside, 'Payroll database', RELAY_ID.trashed, RELAY_ID.card]) {
      const response = await relayGet(harness, `/metadata/object/item/${encodeURIComponent(term)}`);
      expect(response.status).toBe(404);
      expect(await json(response)).toStrictEqual({ success: false, message: 'Not found.' });
    }
    const twin = await relayGet(harness, '/metadata/object/item/twin');
    expect(twin.status).toBe(400);
    const { message } = (await json(twin)) as { message: string };
    expect(message).toMatch(/^More than one result was found\./);
    const blank = await relayGet(harness, '/metadata/list/object/items');
    expect(blank.status).toBe(400);
    const outside = await relayGet(harness, '/metadata/list/object/items?search=Payroll');
    expect(await json(outside)).toStrictEqual({
      success: true,
      data: { object: 'list', data: [] },
    });
  });

  it('RELAY-5 answers no other route under /metadata', async () => {
    const harness = relayHarness();
    for (const path of [
      `/metadata/object/password/${RELAY_ID.database}`,
      '/metadata/status',
      '/metadata',
    ]) {
      const response = await relayGet(harness, path);
      expect(response.status).toBe(404);
      expect(await json(response)).toStrictEqual({ success: false, message: 'Unknown route.' });
    }
  });
});
