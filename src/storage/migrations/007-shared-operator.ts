import type { Migration } from './types.ts';

// Keep the single operator ID and all foreign keys. Old password sessions cannot carry over.
export const sharedOperator: Migration = {
  version: 7,
  name: 'shared-operator',
  sql: `
CREATE TABLE shared_operator(slot INTEGER PRIMARY KEY CHECK(slot=1), subject TEXT NOT NULL);
ALTER TABLE operators DROP COLUMN password_hash;
ALTER TABLE operators DROP COLUMN password_changed_at;
DELETE FROM sessions;
DELETE FROM pending_authorizations;
`,
};
