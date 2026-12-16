import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { fileRegistrations, parseRegistrations } from './relay-registration.ts';

const RECORD = {
  nodeId: 'n-trusted',
  sessionId: 'fleet-session-1',
  expiresAt: 2000,
  collections: [],
  items: [],
  mcpScopes: ['actions:code'],
};
const DOCUMENT = JSON.stringify({ version: 1, registrations: [RECORD] });
const directories: string[] = [];

describe('trusted relay registration file', () => {
  afterEach(() => {
    for (const directory of directories) {
      rmSync(directory, { recursive: true, force: true });
    }
    directories.length = 0;
  });
  it('RELAY-19 accepts only a registered stable id before its expiry', () => {
    const source = fileRegistrations('enforce', '/registry.json', () => DOCUMENT);
    expect(source.find('n-trusted', 1999)).toStrictEqual({ registration: RECORD });
    expect(source.find('n-trusted', 2000)).toStrictEqual({ problem: 'expired' });
    expect(source.find('same-name-foreign-node', 1000)).toStrictEqual({ problem: 'unregistered' });
    expect(source.find(undefined, 1000)).toStrictEqual({ problem: 'no_node_id' });
  });

  it('RELAY-19 fails closed on missing, malformed or unreadable files without a stale fallback', () => {
    expect(fileRegistrations('enforce', undefined).find('n', 0)).toStrictEqual({
      problem: 'registry_unavailable',
    });
    const source = fileRegistrations('enforce', '/registry.json', () => {
      throw new Error('unavailable');
    });
    expect(source.find('n', 0)).toStrictEqual({ problem: 'registry_unavailable' });
    expect(fileRegistrations('enforce', '/registry.json', () => '{').find('n', 0)).toStrictEqual({
      problem: 'registry_unavailable',
    });
  });

  it('RELAY-19 reads replacements on the next request, including removals and narrowing', () => {
    let text = DOCUMENT;
    const source = fileRegistrations('enforce', '/registry.json', () => text);
    expect(source.find('n-trusted', 1000)).toStrictEqual({ registration: RECORD });
    text = JSON.stringify({ version: 1, registrations: [] });
    expect(source.find('n-trusted', 1000)).toStrictEqual({ problem: 'unregistered' });
    text = '{';
    expect(source.find('n-trusted', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
  });

  it('RELAY-19 validates the complete document, rejects duplicate ids, invalid UUIDs and oversized input', () => {
    for (const registrations of [
      [RECORD, RECORD],
      [{ ...RECORD, items: ['not-a-uuid'] }],
      [{ ...RECORD, mcpScopes: ['vault:reveal'] }],
      [{ ...RECORD, mcpScopes: ['unknown'] }],
      [{ ...RECORD, allItems: true }],
      [{ ...RECORD, expiresAt: 0 }],
    ]) {
      expect(() => parseRegistrations(JSON.stringify({ version: 1, registrations }))).toThrow();
    }
    expect(() => parseRegistrations(' '.repeat(1024 * 1024 + 1))).toThrow('size limit');
  });

  it('RELAY-19 uses the disk reader by default and reports its failure', () => {
    expect(
      fileRegistrations('enforce', '/nonexistent/relay-fixture.json').find('n', 0),
    ).toStrictEqual({ problem: 'registry_unavailable' });
  });

  it('RELAY-19 reads real files, sees corruption immediately and bounds oversized files and directories', () => {
    const directory = mkdtempSync(join(tmpdir(), 'relay-registration-'));
    directories.push(directory);
    const file = join(directory, 'registry.json');
    const source = fileRegistrations('enforce', file);
    writeFileSync(file, DOCUMENT);
    expect(source.find('n-trusted', 1000)).toStrictEqual({ registration: RECORD });
    writeFileSync(file, '{');
    expect(source.find('n-trusted', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
    writeFileSync(file, ' '.repeat(1024 * 1024 + 1));
    expect(source.find('n-trusted', 1000)).toStrictEqual({ problem: 'registry_unavailable' });
    expect(fileRegistrations('enforce', directory).find('n', 0)).toStrictEqual({
      problem: 'registry_unavailable',
    });
  });
});
