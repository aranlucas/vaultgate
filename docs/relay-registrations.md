# Registered fleet credential relay

> **Deployment warning:** set
> `VAULTGATE_RELAY_REGISTRATION_MODE=log-only` on VM 130 **before**
> upgrading. The default is `enforce`; combined with today's
> `VAULTGATE_RELAY_ALL_ITEMS=true`, configuration validation fails at
> startup and **all of Vaultgate fails to start**, not just the relay.
> No deployment is authorised by this PR.

This is a source change for review, not a deployment. VM 130, the running
relay, tailnet, ACLs, keys and vault items are unchanged.

## Trust and registration

The registrar is the trusted operator/service that owns the registration
file. The relay has read-only access. Worker sessions have neither write
access to that file nor a registrar credential. There is no registration
HTTP endpoint and no trust in a caller's session name, hostname, tag,
header, prompt, or FD-CREDENTIAL-SCOPE marker.

Set an absolute `VAULTGATE_RELAY_REGISTRATIONS_FILE`. Its parent directory
must be writable only by the trusted registrar, outside any shared worker
checkout or relay-writable directory. Mount the directory read-only into
the relay so atomic replacements remain visible. Publish complete,
schema-validated snapshots with atomic rename. Serialise publishers at
the registrar; do not merge caller-authored registrations into the file.

The reviewed publisher command is:

```sh
node dist/cli.js relay publish-registrations candidate.json /trusted/registrations.json
```

Run the compiled CLI with Node 26 as the trusted publishing service.
This command does not need vault credentials or load the server configuration.
The published file is mode 0600: its owner UID must be the UID
that reads it in the relay container. Keep the directory root-owned with
write access granted only to that publishing service, and mount it
read-only in the relay. Never expose this command as a worker-accessible
action. The command validates the entire candidate before locking; a
concurrent publisher fails, and a failed replacement preserves the
previous manifest. An abandoned lock is an operator investigation, not
an automatic takeover.

The file format is:

```json
{
  "version": 1,
  "registrations": [
    {
      "nodeId": "n-example-stable-id",
      "sessionId": "registered-fleet-session-or-host",
      "expiresAt": 1800000000000,
      "collections": [],
      "items": ["11111111-1111-4111-8111-111111111111"],
      "mcpScopes": ["actions:code"]
    }
  ]
}
```

The registrar must obtain the node's **StableID** from the trusted
Tailscale control plane or local daemon, and bind it to the fleet session
it launched. Do not accept an assistant's claim as proof of that binding.
Use exact item UUIDs derived from the authorised work brief, or a reviewed
fleet collection. Expiry is an integer Unix timestamp in milliseconds.
Register the fleet hosts main, run, infra and admin explicitly by their
observed StableIDs, with named host registrations and bounded renewals;
there is no permanent tag exception. Removing a record or reducing scope
takes effect on the next direct relay request. A re-enrolled node with a
new StableID needs a new registration.

The current cloud launcher has no demonstrated private grant delivery
channel or independently attested node/session discovery. This PR does
not invent one or expose a registrar secret in prompts. Until a trusted
registrar supplies these records, cloud sessions will fail in enforcement
mode. This is an explicit rollout prerequisite, not an implemented
fleet_delegate integration.

**Residual OPEN — step 1b:** add and prove an automatic trusted per-session
registration path before enabling enforcement for cloud sessions. Its
minter must be beyond the session's ability to forge and must bind StableID,
session identity, expiry and scope. Operator manifests are accepted for
step 1 while this runs in explicit log-only mode; they do not close the
automatic-registration residual.

## Enforcement

`VAULTGATE_RELAY_REGISTRATION_MODE=enforce` is the default. Startup
requires the registration file setting and rejects
`VAULTGATE_RELAY_ALL_ITEMS=true`. Configure explicit
`VAULTGATE_RELAY_COLLECTIONS` or `VAULTGATE_RELAY_ITEMS`.

Each request still passes origin, host, LocalAPI, tag, router and source
address checks. The daemon's StableID must then have an unexpired
registration. Missing StableID, unknown node, expired registration,
unreadable file, malformed schema and duplicate node ids fail closed.
The complete document is validated on each request; no last-known-good
snapshot silently outlives a failure.

Every scalar, item, list and metadata lookup uses the intersection of
the global scope and the node's item/collection scope. Credentials whose
names contain `Tailscale` or `tailnet` are always excluded, including
`Tailscale Admin Key` and the cloud join-key items. Keep every other
control-plane credential outside the fleet collection and allowlist.
Names alone are not a reliable classification for a misnamed credential;
the operator must audit membership before enabling enforcement.

`POST /mcp/token` passes the checked registration to the issuer.
The token's scopes are the intersection of the registration's explicit
`mcpScopes`, the scope registry and the client's live consent. Its
expiry never exceeds either the registration expiry or configured token
lifetime. Empty scope or expired registration issues nothing.

This patch deliberately rejects `vault:read`, `vault:reveal` and
`vault:write` in registrations: the MCP vault interface does not support
per-item restrictions, so granting them would bypass this fix.
Use the scoped relay read routes for in-process credentials. Action
scopes still carry the client's existing target grants and policies;
audit those grants for the requested scope before registering a session.
Existing issued bearer tokens are not retroactively narrowed or revoked
when the registration changes.

## Staged rollout and rollback

Deployment remains a separate authorised operation.

1. Before the upgrade, explicitly configure `log-only` as the first warning
   requires. Confirm the existing whole-vault setting will not trigger the
   default enforcement validation failure and take all of Vaultgate down.
2. Before deploying, check relay audit records for existing fleet reads of
   every item whose name contains `tailscale` or `tailnet`, including any
   cloud egress or join key. List those consumers and obtain Jake's decision
   before deploying: the new exclusion applies even in log-only mode and
   could otherwise break them. No such live audit or deployment is implied
   by this source PR.
3. Inventory live fleet sessions, host consumers and their
   credential needs. Confirm the trusted registrar can prove each node's
   StableID/session binding. Prepare registrations and explicit fleet scope;
   omit every tailnet-control item. Confirm the log collector alerts on
   `relay.denied` registration reasons and
   `relay.registration_would_deny`; test the alert delivery.
4. Deploy only after separate authorisation, with explicit
   `VAULTGATE_RELAY_REGISTRATION_MODE=log-only`.
   This migration mode preserves legacy admission, item scope and token
   issuance while recording registration failures. The tailnet-name
   exclusion applies in both modes. A log-only install is **not secured**.
   Deploying without that flag fails closed instead of implicitly retaining
   the old policy.
5. Populate and renew registrations through the trusted registrar. Exercise
   every legitimate host/session, including its next token refresh, against
   a separate enforcement canary. Prove denied-node logs reach the alert
   destination. Resolve every unexplained denial before switching.
6. Only after step 1b is merged and proven for cloud sessions, and a separate
   deployment is authorised, set ALL_ITEMS=false and explicit
   collection/item scope, then enforce.
   Observe denials, scoped lookups and successful legitimate refreshes.
   Record the maximum configured access-token TTL and wait that long after
   the last broad token could be minted. Until pre-enforcement tokens have
   expired or been individually revoked, their old authority remains:
   do not claim the foreign-node credential path fully closed.

Rollback: preserve the reviewed manifest and explicit scope. Restore the
prior manifest atomically if it caused a bad registration. For a policy
rollout failure, explicitly return the mode to `log-only`, record the
reason and time, and alert Jake: this restores legacy admission and broad
token issuance and reopens that risk. Do not restore whole-vault scope
silently. Keep the built-in tailnet-name exclusion. No database schema
change is needed for this patch, so rolling back the binary requires no
database downgrade.
