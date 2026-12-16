# Backup and restore

vaultgate's state is one SQLite file plus one key. Specification:
[07 § 7.4 Backup and restore](../spec/07-storage.md).

## What to back up

| Item                   | Where                                                                                                              | Why                                                                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------- |
| `vaultgate.sqlite`     | `VAULTGATE_DATA_DIR`: `/data` in the container, `/var/lib/vaultgate` on Linux, the `vaultgate-data` share on Azure | The operator account, the enrolled authenticator, recovery codes, OAuth clients, consents, tokens and the audit trail. |
| `VAULTGATE_SECRET_KEY` | `secrets/vaultgate_secret_key` (Compose), `/etc/vaultgate/vaultgate.env` (Linux), Key Vault `secret-key` (Azure)   | Encrypts the stored TOTP secret and the vault connection, and keys session binding. Without it neither can be read.    |

Store the key separately from the database. Together they expose the saved vault credentials
and authenticator seed. Securely retain the [Sidequest settings](../../README.md#sidequest-operator-sign-in)
and verify that the operator can access the registered account.

What you do **not** need:

- The `bw/` directory next to the database. It is the Bitwarden CLI's cache of the encrypted
  vault and its session; it is rebuilt by login and sync on the next start.
- The Bitwarden vault itself. vaultgate stores no vault content, ever. Your vault's backup is
  Bitwarden's or Vaultwarden's own concern.

Treat the database as sensitive. Recovery codes are hashed. The TOTP secret and saved vault
connection are encrypted under `VAULTGATE_SECRET_KEY`.

## Taking a backup

The database runs in WAL mode, so copying the bare file while the process is running is not
safe. Either use SQLite's online backup while running, or copy the file while stopped.

### Docker Compose

Run this from the deployment directory with the same Compose project settings used at
installation. Compose prefixes volume names with the project name. Reuse the stopped
container's mounts so a guessed name cannot create an empty volume.

Back up `secrets/vaultgate_secret_key` separately in secure storage. The following commands
create a private directory under your home directory and archive the database with any matching WAL and shared
memory files. The service stays stopped if copying or verification fails.

```bash
(
  set -eu
  umask 077
  backup=$(mktemp -d "$HOME/vaultgate-backup.XXXXXXXX")
  echo "Backup directory: $backup"
  docker compose stop vaultgate
  docker run --rm --volumes-from "$(docker compose ps -aq vaultgate)":ro alpine \
    sh -ec 'cd /data && test -s vaultgate.sqlite && tar -cf - vaultgate.sqlite*' \
    > "$backup/database.tar"
  test -s "$backup/database.tar"
  tar -tf "$backup/database.tar" > "$backup/contents.txt"
  grep -Fx vaultgate.sqlite "$backup/contents.txt"
  docker compose start vaultgate
)
```

Check that the listing includes `vaultgate.sqlite`. If verification fails, check the project,
container and available disk space before retrying. Keep the last verified backup.

### Debian or Ubuntu

`sqlite3` (package `sqlite3`) can back up the live database consistently:

```bash
sudo sqlite3 /var/lib/vaultgate/vaultgate.sqlite ".backup '/root/vaultgate-backup.sqlite'"
sudo grep VAULTGATE_SECRET_KEY /etc/vaultgate/vaultgate.env > /root/vaultgate-secret-key.env
sudo chmod 0600 /root/vaultgate-backup.sqlite /root/vaultgate-secret-key.env
```

### Azure Container Apps

The database lives on the `vaultgate-data` Azure Files share; snapshot it, and read the key from
Key Vault (it is `secret-key`; the deployment's Key Vault name ends in a hash):

```bash
az storage share snapshot --account-name <storage account> --name vaultgate-data
az keyvault secret show --vault-name <key vault> --name secret-key --query value -o tsv
```

A share snapshot taken while the app is running is crash-consistent, which SQLite in rollback
journal mode (what `VAULTGATE_SQLITE_NETWORK_FS=true` selects) recovers from; for a clean copy,
scale the app to zero first and back to one afterwards.

## Restoring

Keep the service stopped throughout the restore. A stale WAL can replay changes from the
old database onto the restored one. Both commands move the existing database, WAL and
shared memory files together into a private `pre-restore-*` directory inside the data
volume. Record the printed path. If a move fails, the command attempts to put back any
files already moved and exits before installing the backup. On any error, leave the
service stopped and check both directories before proceeding.

### Restore with Docker Compose

From the original Compose project, set `backup` to the verified backup directory printed
above. The helper uses the stopped container's mounts. Its printed path is inside the
volume mounted at `/data`. Only use an archive from your own trusted backup.

```bash
docker compose stop vaultgate &&
docker run --rm -i --volumes-from "$(docker compose ps -aq vaultgate)" alpine \
  sh -ec '
  cd /data
  umask 077
  saved=$(mktemp -d "$PWD/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  echo "Pre-restore directory: $saved"
  for file in vaultgate.sqlite vaultgate.sqlite-wal vaultgate.sqlite-shm; do
    [ -e "$file" ] || continue
    if ! mv "$file" "$saved/"; then
      for old in "$saved"/*; do
        [ -e "$old" ] || continue
        mv "$old" ./
      done
      exit 1
    fi
  done
  tar -xf -
  test -s vaultgate.sqlite
  chown 10001:10001 vaultgate.sqlite*
  chmod 0600 vaultgate.sqlite*
' < "${backup:?Set backup to the verified directory}/database.tar"
```

### Restore on Debian or Ubuntu

These commands use the default data directory and the single-file SQLite backup made
above. Adjust the paths if you changed them. The online backup needs no WAL or shared
memory files.

```bash
sudo systemctl stop vaultgate &&
sudo sh -ec '
  cd /var/lib/vaultgate
  test -s /root/vaultgate-backup.sqlite
  umask 077
  saved=$(mktemp -d "$PWD/pre-restore-$(date -u +%Y%m%dT%H%M%SZ)-XXXXXX")
  echo "Pre-restore directory: $saved"
  for file in vaultgate.sqlite vaultgate.sqlite-wal vaultgate.sqlite-shm; do
    [ -e "$file" ] || continue
    if ! mv "$file" "$saved/"; then
      for old in "$saved"/*; do
        [ -e "$old" ] || continue
        mv "$old" ./
      done
      exit 1
    fi
  done
  install -o vaultgate -g vaultgate -m 0600 /root/vaultgate-backup.sqlite vaultgate.sqlite
  test -s vaultgate.sqlite
'
```

### Restart and verify

After a successful restore, set `VAULTGATE_SECRET_KEY` to the value used at backup time.
Run `docker compose start vaultgate` or `sudo systemctl start vaultgate`. Startup applies
pending migrations and refuses a backup written by a newer major version
(see [Upgrading](upgrading.md)).

Sign in through Sidequest with the same `VAULTGATE_OPERATOR_SUB` and the authenticator
enrolled at backup time. **Delete the preserved `pre-restore-*` directory only after the
service starts and you sign in successfully.** Clients, grants and audit history return to
the backup state. Review changes since the backup, including revocations, and replace the
recovery codes.

## If the key is lost

Start with the restored database and a new `VAULTGATE_SECRET_KEY` (at least 32 random bytes,
base64 or hex). The old authenticator and saved vault connection cannot be decrypted.
The same steps apply if you rotate the key or lose the authenticator. For a lost authenticator
alone, keep the original key and vault connection.

You need **two unused recovery codes** when TOTP is unavailable.

1. Sign in through Sidequest and use the first recovery code for local sign-in.
2. On **Account & security**, use the second code to confirm the sensitive action.
   Choose **Set up a new authenticator** and verify a code from the new authenticator.
3. Generate new recovery codes and save them outside the vault.
4. If the key changed, re-enter the vault connection on **Vault**.

## If the database is lost

Restore a backup if possible. If none survives, a fresh installation loses all local grants,
clients and audit history. The Bitwarden vault itself is separate.

1. Stop the service. Verify the [Sidequest configuration](../../README.md#sidequest-operator-sign-in),
   especially `VAULTGATE_OPERATOR_SUB`.
2. Before starting with an empty data directory, explicitly set `VAULTGATE_BOOTSTRAP_TOKEN`
   to a new random 32-byte value encoded as hex. Startup requires this token for enrolment.
3. Start the service. Within 30 minutes visit `/setup`, sign in through Sidequest and enter
   the token, contact address and new authenticator code. Save the recovery codes offline.
4. Remove `VAULTGATE_BOOTSTRAP_TOKEN`, restart with the updated environment, reconnect the
   vault and authorize each agent again. See [First run](first-run.md).

## Retention

A maintenance task runs hourly and deletes expired codes, sessions and bootstrap tokens, tokens
revoked or expired more than seven days ago, login attempts older than a day and audit events
older than `VAULTGATE_AUDIT_RETENTION_DAYS` (default 365, 1 to 3650). Keep backups for as long
as you want an audit history that outlives that window.
