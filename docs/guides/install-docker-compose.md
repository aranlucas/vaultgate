# Install with Docker Compose

The reference single-VM installation (spec [DEP-3](../spec/09-deployment.md)): the
vaultgate image behind [Caddy](https://caddyserver.com), which obtains and renews the TLS
certificate. You need a VM with Docker Engine and the Compose plugin, a DNS name pointing at
it, and ports 80 and 443 reachable from the internet (hosted agents connect from outside).

## 1. Clone and configure

```bash
git clone https://github.com/aranlucas/vaultgate.git
cd vaultgate
install -m 600 .env.example .env
```

Use a revision with Sidequest support. Compose builds the fork from this checkout.
The upstream release lacks Sidequest. Configure the public host in `.env`.

- `VAULTGATE_DOMAIN`: the hostname Caddy serves, for example `vault.example.com`.
- `VAULTGATE_PUBLIC_URL`: `https://` followed by that same hostname.
- Optionally, to seed the Bitwarden connection from files rather than the console's Vault page:
  `VAULTGATE_BW_CLIENT_ID`, the `user.…` client id of your personal API key, and
  `VAULTGATE_BW_SERVER` for bitwarden.eu, a self-hosted server or Vaultwarden.

Before first start, [register a confidential Sidequest web client](../../README.md#sidequest-operator-sign-in).
Use a non-loopback HTTPS origin for `VAULTGATE_PUBLIC_URL`. Register that origin followed by
`/api/auth/callback/sidequest` as the exact callback, for example
`https://vault.example.com/api/auth/callback/sidequest`. Set these values in `.env`.

- Set `BETTER_AUTH_CLIENT_ID` and `BETTER_AUTH_CLIENT_SECRET` from the registration.
- Generate an independent random session secret of at least 32 characters for `BETTER_AUTH_SECRET`.
- Set `VAULTGATE_OPERATOR_SUB` to the single allowed Sidequest user ID (`sub`). Verify it
  before starting because the database pins it.
- For a new installation, set `VAULTGATE_BOOTSTRAP_TOKEN` to 32 random bytes encoded as hex.
  Keep a secure copy for enrolment. The service will not generate or log the token.

## 2. Secrets as files

```bash
mkdir -p secrets
head -c 32 /dev/urandom | base64 > secrets/vaultgate_secret_key
touch secrets/bw_password secrets/bw_client_secret
chmod 0400 secrets/* && sudo chown 10001 secrets/*
```

The two Bitwarden files are mounted either way; empty, they mean "not set" and you connect the
vault on the console's Vault page after the first sign-in
([First run, section 6](first-run.md#6-connect-the-vault)). To seed the connection from files
instead, write the master password into `secrets/bw_password` and the API key client secret into
`secrets/bw_client_secret` (`printf '%s' '…' > secrets/bw_password`) and set
`VAULTGATE_BW_CLIENT_ID` in `.env`; all three are needed, and they are ignored once the account
page has saved a connection.

The container runs as uid 10001, so each file must be readable by that user and nobody else; a
world-readable secret file is reported at start-up (spec CFG-1). Back up
`secrets/vaultgate_secret_key` with the data volume: without it the TOTP secret and the saved
vault connection in the database cannot be decrypted.

## 3. Start

```bash
docker compose up --build -d
docker compose logs -f vaultgate
```

Within 30 minutes, open `/setup` on the public origin and sign in through Sidequest.
Enter the bootstrap token, contact address and a code from the new authenticator.
Save the recovery codes outside the vault and remove `VAULTGATE_BOOTSTRAP_TOKEN`
from `.env`. See [First run](first-run.md) for the full enrolment steps. Recreate the container with
`docker compose up -d --force-recreate vaultgate` to clear its copy.
`docker compose ps` reports `healthy` once `/healthz` answers, and
`curl -fsS https://vault.example.com/healthz` should return `{"status":"ok"}`.

## 4. The code search sidecar (optional)

The [code connector](code-search.md) (Semble code search over GitHub repositories) needs its
sidecar, the `code` service under the `code` profile. In `.env` set
`VAULTGATE_ENABLE_ACTIONS=true`, `VAULTGATE_ACTIONS_ENABLE_CODE=true` and
`VAULTGATE_ACTIONS_CODE_URL=http://code:8000`, then:

```bash
docker compose --profile code up --build -d
docker compose logs -f code
```

The sidecar shares only the internal `code` network with vaultgate (`internal: true`), so it has
no route to the internet, the host or Caddy, and it publishes no port. It runs with a read-only
root filesystem, every capability dropped, a memory limit (`VAULTGATE_CODE_MEMORY_LIMIT`, 2 GB by
default) and a process limit, and keeps its snapshots and indexes in the `vaultgate-code` volume,
which can always be rebuilt (spec [ACT-114](../spec/14a-code-connector.md)). Pass
`--profile code` to every later `up` as well.

## What the Compose file enforces

- Read-only root filesystem, `tmpfs` on `/tmp`, every capability dropped, `no-new-privileges`.
- Port 8080 is not published; only Caddy, on the Compose network, reaches vaultgate.
- Caddy is pinned by tag and digest and keeps all capabilities but `NET_BIND_SERVICE`.
- State lives in the `vaultgate-data` volume (SQLite database and Bitwarden CLI app data).

## Upgrading

Follow [Upgrading](upgrading.md#docker-compose) to rebuild from a reviewed fork revision.
