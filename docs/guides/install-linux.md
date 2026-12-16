# Install on Debian or Ubuntu with `install.sh`

The bare-Linux installation (spec [DEP-4 and DEP-5](../spec/09-deployment.md)). The script
creates a system user, installs each release to `/opt/vaultgate/<version>` behind a `current`
symlink, writes `/etc/vaultgate/vaultgate.env` (root, mode 0600), creates
`/etc/vaultgate/secrets` for file-based secrets, keeps state in `/var/lib/vaultgate` and runs the
service under a hardened systemd unit. Node 26 and the Bitwarden CLI come from their official
release archives with SHA-256 verification; apt installs only `curl`, `ca-certificates`, `unzip`,
`xz-utils` and `libatomic1` (Node 26 needs it and Ubuntu 24.04 cloud images ship without it).
Other distributions are refused; use the [Compose install](install-docker-compose.md) there.

Read [`install.sh`](../../install.sh) before running it. It prints every step.

## 1. Run the installer

Use only a [release of this fork](https://github.com/aranlucas/vaultgate/releases) that includes
Sidequest, the Linux tarball and its matching checksum. Until one is published, use
[Docker Compose](install-docker-compose.md). The upstream installer and archive lack Sidequest.

Set `VERSION` to the verified release number without the leading `v`. Read the matching
script and install that version.

```bash
curl -fsSLo install.sh "https://raw.githubusercontent.com/aranlucas/vaultgate/v${VERSION:?}/install.sh"
less install.sh
sudo bash install.sh --version "$VERSION"
```

## 2. Configure

```bash
sudoedit /etc/vaultgate/vaultgate.env
```

Before first start, [register a confidential Sidequest web client](../../README.md#sidequest-operator-sign-in).
Use a non-loopback HTTPS origin for `VAULTGATE_PUBLIC_URL`. Register that origin followed by
`/api/auth/callback/sidequest` as the exact callback, for example
`https://vault.example.com/api/auth/callback/sidequest`. Set these values in `/etc/vaultgate/vaultgate.env`.

- Set `BETTER_AUTH_CLIENT_ID` and `BETTER_AUTH_CLIENT_SECRET` from the registration.
- Generate an independent random session secret of at least 32 characters for `BETTER_AUTH_SECRET`.
- Set `VAULTGATE_OPERATOR_SUB` to the single allowed Sidequest user ID (`sub`). Verify it
  before starting because the database pins it.
- For a new installation, set `VAULTGATE_BOOTSTRAP_TOKEN` to 32 random bytes encoded as hex.
  Keep a secure copy for enrolment. The service will not generate or log the token.

`VAULTGATE_SECRET_KEY` is already generated; back it up together with
`/var/lib/vaultgate`. The full reference is [spec 08](../spec/08-configuration.md).

To keep Bitwarden secrets out of the environment file, write each one to `/etc/vaultgate/secrets/` and
point the matching `<NAME>_FILE` variable at it. The service reads those files as the `vaultgate`
user (not as root), so each file must belong to that user and to nobody else; `install` sets the
owner and mode in one step and reads the value from standard input, so it never lands in your
shell history:

```bash
sudo install -m 0600 -o vaultgate -g vaultgate /dev/stdin /etc/vaultgate/secrets/bw_password
sudo install -m 0600 -o vaultgate -g vaultgate /dev/stdin /etc/vaultgate/secrets/bw_client_secret
```

Type the value, press Enter, then Ctrl-D. In `vaultgate.env` add
`VAULTGATE_BW_PASSWORD_FILE=/etc/vaultgate/secrets/bw_password`,
`VAULTGATE_BW_CLIENT_SECRET_FILE=/etc/vaultgate/secrets/bw_client_secret` and
`VAULTGATE_BW_CLIENT_ID=user.…`. A `_FILE` variable always wins over the plain one, and a
world-readable secret file is reported as a warning at start-up. `VAULTGATE_BW_CLIENT_ID` is not
a secret and has no `_FILE` form.

This seeding is optional. The usual way is to leave the three Bitwarden lines commented out,
start the service, create the operator account, and connect the vault on the console's Vault page
([First run, section 6](first-run.md#6-connect-the-vault)); the connection is stored encrypted
in the database and takes effect without a restart. Once saved there, the environment values are
ignored.

## 3. Put a reverse proxy in front

vaultgate listens on `127.0.0.1:8080`. Terminate TLS with Caddy or nginx as described in
[`reverse-proxy.md`](reverse-proxy.md); the snippets are also in
`/opt/vaultgate/current/deploy/proxy/`.

## 4. Start and bootstrap

```bash
sudo systemctl start vaultgate
sudo journalctl -u vaultgate -n 50
```

Within 30 minutes, open `/setup` on the public origin and sign in through Sidequest.
Enter the bootstrap token, contact address and a code from the new authenticator.
Save the recovery codes outside the vault and remove `VAULTGATE_BOOTSTRAP_TOKEN`
from `/etc/vaultgate/vaultgate.env`. See [First run](first-run.md) for the full enrolment steps.
Run `sudo systemctl restart vaultgate` to clear the token from the service environment.

## 5. The code search sidecar (optional)

The [code connector](code-search.md) (Semble code search over GitHub repositories) needs its
sidecar. Add `--with-code-sidecar` to the installer:

```bash
sudo bash install.sh --version "$VERSION" --with-code-sidecar
```

It downloads `vaultgate-code-<version>.tgz` from the same release and verifies it against its
`.sha256`, creates the system user `vaultgate-code`, installs the Python dependencies from the
release's hash-locked `requirements.txt` (wheels only) into a virtual environment, downloads the
embedding model at its pinned revision and checks every file against the SHA-256 in `model.json`,
extracts `semble`'s tree-sitter grammars from their wheel into a read-only directory and checks
their digests (the sidecar refuses to start without them, since `semble` would otherwise fall back
to cutting files into lines), and runs the sidecar as `vaultgate-code.service` on the Unix socket
`/run/vaultgate-code/code.sock`, which only the `vaultgate-code` group may open. The `vaultgate`
user is added to that group, and `/etc/vaultgate/vaultgate.env` gains
`VAULTGATE_ACTIONS_ENABLE_CODE=true` and `VAULTGATE_ACTIONS_CODE_URL=unix:/run/vaultgate-code/code.sock`
when they are not set yet; nothing else in the file changes. The connector also needs the actions
layer itself, `VAULTGATE_ENABLE_ACTIONS=true`. It needs Python 3.12 (Ubuntu 24.04 has it; apt adds
`python3.12-venv` when it is missing) and about 1 GB of free memory for the model, a build and
the loaded indexes.

The sidecar's unit has no network interface but a loopback of its own
(`PrivateNetwork=yes`, `IPAddressDeny=any`, `RestrictAddressFamilies=AF_UNIX`) and systemd's other
sandboxing, so it can reach neither the internet nor `bw serve`; vaultgate fetches each
repository itself and streams it in (spec [ACT-114](../spec/14a-code-connector.md)). Its limits
are commented out in `/etc/vaultgate/vaultgate-code.env`. The unit caps the service at 2 GB
(`MemoryMax`); for large repositories, raise it in a drop-in that upgrades keep
(`sudo systemctl edit vaultgate-code`, then `[Service]` and `MemoryMax=4G`) together with
`VAULTGATE_CODE_MAX_MEMORY_BYTES`. Once installed, every re-run of the installer upgrades the
sidecar with the core, since the two speak one protocol version.

```bash
sudo systemctl status vaultgate-code
sudo journalctl -u vaultgate-code -n 50
systemd-analyze security vaultgate-code
```

## 6. Capping login sessions (optional, dedicated host)

On a host that runs nothing but vaultgate, add `--cap-login-sessions` (spec
[DEP-13](../spec/09-deployment.md)). The installer then puts
`/etc/systemd/system/user-.slice.d/50-vaultgate-headroom.conf` in place: `MemoryHigh=768M`,
`MemoryMax=1G` and `CPUWeight=25` on each `user-<UID>.slice`. That is **one budget per login
user**, shared by all of that user's SSH sessions, `sudo` commands included. A runaway command is
throttled and then OOM-killed inside its own slice, so it cannot drive the host into a global OOM
beside a sidecar build at its cap. This matters because a command left running after its SSH
client gave up can outlive the connection: a root `sudo` child cannot be signalled by the
unprivileged session. vaultgate, the sidecar, cron and timers run in `system.slice` and are not
capped; start a long administrative job, an unattended upgrade for example, with `systemd-run` to
run it there too.
The cap applies to running sessions at once. Every re-run of the installer keeps the file current,
so change a value in a later drop-in beside it (for example `60-local.conf`).

```bash
systemctl show user-$(id -u).slice -p MemoryHigh -p MemoryMax -p CPUWeight
```

## Layout

| Path                                    | Purpose                                              |
| --------------------------------------- | ---------------------------------------------------- |
| `/opt/vaultgate/<version>`              | One release: `dist`, `node_modules`, `deploy`        |
| `/opt/vaultgate/current`                | Symlink to the active release                        |
| `/etc/vaultgate/vaultgate.env`          | Configuration, root-only, never overwritten          |
| `/etc/vaultgate/secrets/`               | `<NAME>_FILE` secrets, owner `vaultgate`, mode 0700  |
| `/var/lib/vaultgate`                    | SQLite database and Bitwarden CLI app data           |
| `/usr/local/bin/node`                   | Node 26 from nodejs.org (or your existing Node ≥ 26) |
| `/usr/local/bin/bw`                     | Bitwarden CLI, version pinned in the script          |
| `/etc/systemd/system/vaultgate.service` | The unit from `deploy/systemd/`                      |

With `--with-code-sidecar`:

| Path                                         | Purpose                                                           |
| -------------------------------------------- | ----------------------------------------------------------------- |
| `/opt/vaultgate-code/<version>`              | The sidecar: `app`, `venv`, the verified `model` and `grammars`   |
| `/opt/vaultgate-code/current`                | Symlink to the active sidecar release                             |
| `/etc/vaultgate/vaultgate-code.env`          | The sidecar's limits (optional), never overwritten                |
| `/var/lib/vaultgate-code`                    | Snapshots and indexes; losing it costs only the time to rebuild   |
| `/run/vaultgate-code/code.sock`              | The socket vaultgate reaches it on (group `vaultgate-code`, 0660) |
| `/etc/systemd/system/vaultgate-code.service` | The unit from `deploy/systemd/`                                   |

With `--cap-login-sessions`, `/etc/systemd/system/user-.slice.d/50-vaultgate-headroom.conf`, the
drop-in from `deploy/systemd/user-.slice.d/`.

## Upgrading and rolling back

Repeat step 1 with the next verified fork release. The configuration file and the secrets
directory are kept, `current` moves to the new release and the service restarts. To roll back within a major version:
`sudo ln -sfn /opt/vaultgate/<previous> /opt/vaultgate/current && sudo systemctl restart vaultgate`.
Database migrations are forward-only, so a major version cannot be rolled back this way.

## Hardening

The unit runs with `NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`,
`PrivateDevices`, an empty capability set, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`,
`SystemCallFilter=@system-service` and `ReadWritePaths=/var/lib/vaultgate` only. Inspect the
result with `systemd-analyze security vaultgate`.
