import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { publishRelayRegistrations } from './relay-registration-publisher.ts';

const DOCUMENT = JSON.stringify({
  version: 1,
  registrations: [
    {
      nodeId: 'operator-registered-node',
      sessionId: 'registered-session',
      expiresAt: 2000,
      collections: ['11111111-1111-4111-8111-111111111111'],
      items: ['22222222-2222-4222-8222-222222222222'],
      mcpScopes: ['actions:code'],
    },
  ],
});
const PRIOR = 'previous trusted manifest';
const FAILURE = 'Relay registration publication failed.';
describe('trusted relay registration publisher', () => {
  let directory: string;
  let candidate: string;
  let destination: string;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'relay-publisher-'));
    candidate = join(directory, 'candidate.json');
    destination = join(directory, 'registrations.json');
    writeFileSync(candidate, DOCUMENT);
    writeFileSync(destination, PRIOR);
  });

  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('RELAY-19 atomically replaces a validated manifest with private permissions', () => {
    publishRelayRegistrations(candidate, destination);
    expect(readFileSync(destination, 'utf8')).toBe(DOCUMENT);
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(readdirSync(directory)).toHaveLength(2);
    expect(existsSync(`${destination}.lock`)).toBe(false);
  });

  it('RELAY-19 publishes an empty manifest to remove prior registrations', () => {
    publishRelayRegistrations(candidate, destination);
    const empty = JSON.stringify({ version: 1, registrations: [] });
    writeFileSync(candidate, empty);
    publishRelayRegistrations(candidate, destination);
    expect(readFileSync(destination, 'utf8')).toBe(empty);
  });

  it.each(['{private-input', '{"version":2,"registrations":[]}', ' '.repeat(1024 * 1024 + 1)])(
    'RELAY-19 preserves the prior manifest on invalid or oversized candidate %#',
    (text) => {
      writeFileSync(candidate, text);
      expect(() => {
        publishRelayRegistrations(candidate, destination);
      }).toThrow(FAILURE);
      expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
      expect(existsSync(`${destination}.lock`)).toBe(false);
    },
  );

  it('RELAY-19 rejects invalid UTF-8 without publishing a replacement character', () => {
    writeFileSync(candidate, Buffer.from([0xff]));
    expect(() => {
      publishRelayRegistrations(candidate, destination);
    }).toThrow(FAILURE);
    expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
  });

  it('RELAY-19 refuses symlinks, directories and unavailable candidates', () => {
    const link = join(directory, 'candidate-link');
    symlinkSync(candidate, link);
    expect(() => {
      publishRelayRegistrations(link, destination);
    }).toThrow(FAILURE);
    expect(() => {
      publishRelayRegistrations(directory, destination);
    }).toThrow(FAILURE);
    expect(() => {
      publishRelayRegistrations(join(directory, 'missing'), destination);
    }).toThrow(FAILURE);
    expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
  });

  it('RELAY-19 refuses an existing lock without removing another publisher lock', () => {
    const lock = `${destination}.lock`;
    mkdirSync(lock);
    writeFileSync(join(lock, 'owner'), 'operator');
    expect(() => {
      publishRelayRegistrations(candidate, destination);
    }).toThrow(FAILURE);
    expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
    expect(readFileSync(join(lock, 'owner'), 'utf8')).toBe('operator');
  });

  it('RELAY-19 excludes a competing publisher until the first replacement commits', () => {
    const competingCandidate = join(directory, 'competing.json');
    writeFileSync(competingCandidate, DOCUMENT);
    let blocked: unknown;
    const write: typeof writeFileSync = (file, data, options) => {
      try {
        publishRelayRegistrations(competingCandidate, destination);
      } catch (error) {
        blocked = error;
      }
      expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
      writeFileSync(file, data, options);
    };
    publishRelayRegistrations(candidate, destination, write);
    expect(blocked).toStrictEqual(new Error(FAILURE));
    expect(readFileSync(destination, 'utf8')).toBe(DOCUMENT);
    expect(existsSync(`${destination}.lock`)).toBe(false);
  });

  it('RELAY-19 removes a partial write and releases its own lock on write failure', () => {
    const failWrite: typeof writeFileSync = (file) => {
      writeFileSync(file, 'partial');
      throw new Error('sensitive internal path and input');
    };
    expect(() => {
      publishRelayRegistrations(candidate, destination, failWrite);
    }).toThrow(FAILURE);
    expect(readFileSync(destination, 'utf8')).toBe(PRIOR);
    expect(readdirSync(directory)).toHaveLength(2);
    expect(existsSync(`${destination}.lock`)).toBe(false);
    publishRelayRegistrations(candidate, destination);
    expect(readFileSync(destination, 'utf8')).toBe(DOCUMENT);
  });

  it('RELAY-19 removes temporary data when the destination cannot be replaced', () => {
    rmSync(destination);
    mkdirSync(destination);
    writeFileSync(join(destination, 'prior'), PRIOR);
    expect(() => {
      publishRelayRegistrations(candidate, destination);
    }).toThrow(FAILURE);
    expect(readFileSync(join(destination, 'prior'), 'utf8')).toBe(PRIOR);
    expect(existsSync(`${destination}.lock`)).toBe(false);
  });
});
