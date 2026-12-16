/**
 * RELAY-19: trusted SERVICE/OPERATOR publishing only; never expose this through
 * a worker-session HTTP/MCP action. Provision the destination directory as
 * root-owned and writable only by root/the publishing service, never workers.
 * An abandoned lock requires operator investigation, never automatic takeover.
 */
import {
  closeSync,
  constants,
  fsyncSync,
  fstatSync,
  mkdirSync,
  openSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { parseRegistrations } from './relay-registration.ts';

const MAX_BYTES = 1024 * 1024;
const FAILURE = 'Relay registration publication failed.';

/**
RELAY-19: bound allocation and refuse symlinks and inputs that are not regular files.
*/
function readCandidate(candidate: string): string {
  const fd = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      throw new Error(FAILURE);
    }
    const bytes = Buffer.alloc(MAX_BYTES + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count));
  } finally {
    closeSync(fd);
  }
}

/**
RELAY-19: only a complete, flushed candidate can replace the live file.
*/
function replaceManifest(text: string, destination: string, write: typeof writeFileSync): void {
  const lock = `${destination}.lock`;
  mkdirSync(lock, { mode: 0o700 });
  try {
    const temporary = join(lock, 'manifest.json');
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      write(fd, text, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, destination);
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

/**
 * RELAY-19: validate before acquiring an exclusive lock and atomic replacement.
 * Errors intentionally exclude candidate data, filesystem paths and causes.
 */
export function publishRelayRegistrations(
  candidate: string,
  destination: string,
  write: typeof writeFileSync = writeFileSync,
): void {
  try {
    const text = readCandidate(candidate);
    parseRegistrations(text);
    replaceManifest(text, destination, write);
  } catch {
    throw new Error(FAILURE);
  }
}
