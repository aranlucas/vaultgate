/**
 * `node dist/cli.js audit export --from <iso> --to <iso> [--format csv]
 * [--stream actions]` (OPS-5, ACT-62): the same export as the account page,
 * for scripted retention; `--stream actions` exports the `action_calls` rows.
 * Reads the store read-only under the server's configuration and streams
 * the lines to standard output; nothing else in the process writes there.
 */
import { parseExportArguments, USAGE, writeAuditExport } from './audit/export-command.ts';
import { publishRelayRegistrations } from './auth/relay-registration-publisher.ts';
import { loadConfig } from './config/index.ts';
import { openReadOnlyDatabase } from './storage/database.ts';
import { databasePath } from './storage/index.ts';

const commandArguments = process.argv.slice(2);

function publishRegistrations(): void {
  const [candidate, destination] = commandArguments.slice(2);
  if (candidate === undefined || destination === undefined || commandArguments.length !== 4) {
    process.stderr.write(
      'Usage: vaultgate relay publish-registrations <candidate> <destination>\n',
    );
    process.exitCode = 2;
    return;
  }
  try {
    publishRelayRegistrations(candidate, destination);
  } catch {
    process.stderr.write('Relay registration publication failed.\n');
    process.exitCode = 1;
  }
}

async function exportAudit(): Promise<void> {
  const loaded = loadConfig(process.env);
  if (!loaded.ok) {
    process.stderr.write(`vaultgate: ${loaded.error.message}\n`);
    process.exit(1);
  }
  const request = parseExportArguments(commandArguments);
  if (!request.ok) {
    process.stderr.write(`vaultgate: ${request.error.message}\n${USAGE}\n`);
    process.exit(2);
  }
  const database = openReadOnlyDatabase(databasePath(loaded.value.config));
  try {
    await writeAuditExport(database, request.value, process.stdout);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`vaultgate: audit export failed: ${message}\n`);
    process.exitCode = 1;
  } finally {
    database?.close();
  }
}

if (commandArguments[0] === 'relay' && commandArguments[1] === 'publish-registrations') {
  publishRegistrations();
} else {
  await exportAudit();
}
