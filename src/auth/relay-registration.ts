/**
 * RELAY-19: the trusted operator's node registrations. This file is never
 * written by a relay request. A failed read invalidates the entire snapshot;
 * there is no stale-cache fallback and no name/tag-based registration.
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';

import { z } from 'zod';

import { SCOPES } from '../scopes/registry.ts';

const MAX_BYTES = 1024 * 1024;
const MAX_REGISTRATIONS = 1000;
const UUID = z.uuid();

// RELAY-21: these scopes would bypass the relay's per-item filter. They
// cannot be issued until the MCP vault interface supports per-item grants.
const registrationSchema = z.strictObject({
  nodeId: z.string().min(1).max(128),
  sessionId: z.string().min(1).max(256),
  expiresAt: z.number().int().positive(),
  collections: z.array(UUID).max(100),
  items: z.array(UUID).max(500),
  mcpScopes: z
    .array(z.enum(SCOPES))
    .max(SCOPES.length)
    .refine((scopes) =>
      scopes.every((scope) => !['vault:read', 'vault:reveal', 'vault:write'].includes(scope)),
    ),
});

const manifestSchema = z
  .strictObject({
    version: z.literal(1),
    registrations: z.array(registrationSchema).max(MAX_REGISTRATIONS),
  })
  .refine(
    ({ registrations }) =>
      new Set(registrations.map((entry) => entry.nodeId)).size === registrations.length,
  );

export type RelayRegistration = z.output<typeof registrationSchema>;
export type RegistrationMode = 'log-only' | 'enforce';
export type RegistrationProblem =
  'registry_unavailable' | 'unregistered' | 'expired' | 'no_node_id';
export type RegistrationResult =
  { readonly registration: RelayRegistration } | { readonly problem: RegistrationProblem };

export interface RelayRegistrations {
  readonly mode: RegistrationMode;
  readonly find: (nodeId: string | undefined, now: number) => RegistrationResult;
}

/**
RELAY-19: validate the whole document before making any record usable.
*/
export function parseRegistrations(text: string): readonly RelayRegistration[] {
  if (Buffer.byteLength(text) > MAX_BYTES) {
    throw new Error('Relay registration file exceeds its size limit.');
  }
  return manifestSchema.parse(JSON.parse(text)).registrations;
}

/**
RELAY-19: refuse devices, symlinks and oversized files without reading them.
*/
function readRegistrationFile(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES) {
      throw new Error('Invalid relay registration file.');
    }
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    const count = readSync(fd, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, count).toString('utf8');
  } finally {
    closeSync(fd);
  }
}

/**
RELAY-19: synchronous bounded reads see atomic publisher replacements.
*/
export function fileRegistrations(
  mode: RegistrationMode,
  path: string | undefined,
  read: (path: string) => string = readRegistrationFile,
): RelayRegistrations {
  return {
    mode,
    find(nodeId, now) {
      if (nodeId === undefined) {
        return { problem: 'no_node_id' };
      }
      try {
        if (path === undefined) {
          return { problem: 'registry_unavailable' };
        }
        const registration = parseRegistrations(read(path)).find(
          (entry) => entry.nodeId === nodeId,
        );
        if (registration === undefined) {
          return { problem: 'unregistered' };
        }
        return registration.expiresAt <= now ? { problem: 'expired' } : { registration };
      } catch {
        return { problem: 'registry_unavailable' };
      }
    },
  };
}
