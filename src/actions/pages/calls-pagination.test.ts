import { describe, expect, it } from 'vitest';

import { callHistoryPage, type CallItem, writesPage } from './calls.ts';

const call: CallItem = {
  at: '2026-09-22T12:00:00.000Z',
  targetId: 'example',
  targetName: 'Example',
  tool: 'example',
  operation: 'write',
  classification: 'POST',
  outcome: 'ok',
  outputBytes: 0,
  clientId: 'agent',
  clientName: 'Agent',
  argumentsExcerpt: '{}',
  callerTag: '',
};

const page = { calls: [call], older: { at: 42, id: 'row' } };

describe('call trail pagination', () => {
  it('ACT-63 names the writes filter in the link to older writes', () => {
    expect(writesPage(page).body.markup).toContain(
      'href="/account/actions/writes?before=42.row">Older writes</a>',
    );
  });

  it('ACT-63 offers older calls for a single connection', () => {
    const history = callHistoryPage({ ...page, targetId: 'example', targetName: 'Example' });
    expect(history.body.markup).toContain(
      'href="/account/actions/example/calls?before=42.row">Older calls</a>',
    );
  });
});
