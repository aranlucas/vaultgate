# Upgrading

Releases follow semantic versioning. Patch and minor upgrades are in place: put the new version
in, restart, done. Database migrations run automatically at start-up and are forward-only. A
major version documents anything more under an **Upgrading** heading in
[`CHANGELOG.md`](../../CHANGELOG.md); read it before moving across a major boundary.
Specification: [10 § 10.5](../spec/10-operations.md) and [07 § 7.1](../spec/07-storage.md).

Take a [backup](backup-and-restore.md) first. It is the only way back once a migration has run.

Before the first Sidequest upgrade, set the [client, session and operator settings](../../README.md#sidequest-operator-sign-in).
Keep the original `VAULTGATE_SECRET_KEY`. Existing operators skip bootstrap enrolment.

## Docker Compose

Check out the reviewed revision of the Sidequest fork in the deployment directory.
Build from that checkout. With the optional sidecar, add `--profile code` before `up`
to rebuild both services together.

```bash
docker compose up --build -d
docker compose logs -f vaultgate
```

## Debian or Ubuntu

Follow [the Linux installer instructions](install-linux.md#1-run-the-installer) with the
verified Sidequest fork release you want to install.

The script downloads and verifies the release tarball, installs it to `/opt/vaultgate/<version>`,
moves the `current` symlink and restarts the service. Where the code sidecar is installed
(`--with-code-sidecar`), every re-run upgrades it too, to `/opt/vaultgate-code/<version>`; its
snapshots and indexes in `/var/lib/vaultgate-code` are kept, and an index built by another
`semble` version or model revision is rebuilt on its next use. `/etc/vaultgate/vaultgate.env` is never
overwritten. The installer also updates the Bitwarden CLI when the release pins a newer one; the
process refuses to start with a CLI below its minimum, so a CLI you manage yourself must keep up.

## Azure Container Apps

Use your adapted [Azure deployment](../../deploy/azure/README.md) with images built from
the same reviewed fork revision for the app and optional sidecar. Preserve the Sidequest settings.

## What to check afterwards

```bash
curl -fsS https://vault.example.com/healthz
curl -fsS https://vault.example.com/readyz
```

and, in the log, `configuration loaded` (the settings the new version saw), `bitwarden cli
version`, and `vault ready`. Then make one tool call from any connected client; tokens and
consents survive an upgrade, so nothing needs reconnecting.

## Rolling back

Within a major version, run the previous release again:

- Compose: check out the previous Sidequest revision and run `docker compose up --build -d`.
- Linux: `sudo ln -sfn /opt/vaultgate/<previous> /opt/vaultgate/current && sudo systemctl restart vaultgate`;
  with the code sidecar, move `/opt/vaultgate-code/current` back too and restart `vaultgate-code` first.
- Azure: `az containerapp update … --image …:<previous>`.

This works as long as the newer version applied no migration. Migrations are forward-only and
each applied one is recorded with a checksum; an older build that finds an applied migration it
does not know refuses to start, as does any build that finds a database written by a newer major
version. In that case restore the pre-upgrade database from your backup and then start the
previous release.

## Keeping current

Watch the repository's releases (GitHub → Watch → Custom → Releases). Security fixes are
announced there and described in `CHANGELOG.md`; `SECURITY.md` explains how they are reported.
