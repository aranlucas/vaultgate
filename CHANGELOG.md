# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.1.0-rc.40] - 2026-12-15

### Security

- Replace the code sidecar's unpatched `orjson` dependency with pinned `meteorjson` 3.13.0.
  Its compatibility shim serves Semble and vicinity's legacy imports; the original package is
  excluded from the lock and every runtime export. No dependency-audit exception is added.
- Reject a code-sidecar install or boot if the original `orjson` distribution is present or
  its compatibility import no longer resolves to meteorjson, before activating the installation
  or loading the search engine.

### Added

- HTTP targets can set `policy.redact_query_params` to mask destination-issued query tokens
  in visible response headers and text and JSON bodies before they reach an agent. JSON escapes,
  nested URLs and HTML/XML ampersand entities are covered; malformed or capped JSON is withheld.
  Binary handling and output caps remain.

## [0.1.0-rc.39] - 2026-12-07

### Added

- RELAY-18: the credential relay answers `GET /metadata/object/item/<id or term>` and
  `GET /metadata/list/object/items?search=<term>`: the item and list routes' bodies, scope and
  lookup rules, built from the item summary alone, with `notes`, `login.password` and every
  hidden field's value `null`. They never read a secret, so a client that only compares views of
  the vault (the fleet's `bw serve` drift probe) no longer receives every matching item's
  secrets on each probe. They are audited as `relay.item_metadata` and `relay.list_metadata`.

## [0.1.0-rc.38] - 2026-12-01

### Fixed

- VAULT-21: status polls no longer crash `bw serve`. VAULT-20 alone did not stop the
  `Lock file is already being held` exits: Bitwarden CLI 2026.9.0 re-parses its whole state file
  under that lock for every state access, and the credential relay's `/status`, which every cloud
  session polls at start-up, cost one `bw serve` call per poll. Herds of polls kept the lock held
  until `bw serve` exited, and polls during the restart set off the next exit. A status read now
  sends nothing while the backend is not ready, and at most one `GET /status` every 5 s while it is.

## [0.1.0-rc.37] - 2026-11-29

### Added

- DEP-13: `install.sh --cap-login-sessions` caps each login user's sessions (`sudo` included) at
  `MemoryHigh=768M`, `MemoryMax=1G`, `CPUWeight=25` on a dedicated host, so a runaway SSH
  command is OOM-killed in its own slice instead of exhausting the host. Re-runs keep it current.

### Fixed

- VAULT-20: `bw serve` no longer exits under concurrent load (`Lock file is already being held`),
  which failed every vault call until it restarted. vaultgate now sends it one call at a time; the
  60 s bound covers the wait, and a call still waiting then times out unsent. Only the shutdown
  `POST /lock` skips the queue.

## [0.1.0-rc.36] - 2026-11-20

### Added

- MCP-21: **`search_items` pages through every matching item.** Results are ordered by item id;
  `limit` now takes up to 100 (default still 50), and a result with more to come has
  `truncated: true` and a new `next_cursor`. Calling again with the same filters and
  `cursor: <next_cursor>` returns the next page, and the last page has `next_cursor: null`. A
  cursor carries only the last item id and its search; one from another search, or a malformed
  one, is refused with `invalid_cursor`. A sweep terminates, never repeats an item and never skips
  one that existed throughout, even if the vault changes between pages. Pages carry the same
  metadata summary as before (MCP-18 redaction unchanged), so a whole-vault metadata sweep, such
  as an expiry census, no longer stops at 50 items.

### Changed

- `search_items` now returns items in id order rather than in the order `bw serve` lists them.

### Upgrading

A client connected before the upgrade sees the new `cursor` input and `next_cursor` output only
after it reconnects and lists the tools again.

## [0.1.0-rc.35] - 2026-11-17

### Added

- MCP-19, MCP-20: **items can be written into an organisation collection.** `create_item` takes
  an optional `collection_id` and creates the item in that collection's organisation, and the
  new `move_item_to_collection` (`vault:write`) moves an item from the account's own vault into
  one (Bitwarden's "move to organisation", `bw serve` `POST /move/{id}/{organizationId}`). The
  organisation must be listed in the new `VAULTGATE_WRITE_ORGANIZATIONS` (comma-separated
  organisation ids); with it empty, the default, both refuse with `policy_denied` and write
  nothing. A collection the account cannot see is `not_found`; `move_item_to_collection`
  refuses an item already in an organisation (`item_in_organization`) or in the trash
  (`item_in_trash`). Both return the item summary, never a secret value, and are audited like
  the other writes; the move records its item id.

### Upgrading

To use the new tools, set `VAULTGATE_WRITE_ORGANIZATIONS` to the organisation ids agents may
write into and restart. A client connected before the upgrade sees the new tool and input only
after it reconnects and lists the tools again.

## [0.1.0-rc.34] - 2026-11-13

### Added

- RELAY-17, ACT-131: **a call made with a credential-relay token now names its node.** When
  `/mcp/token` issues a relay token, the admitted node's MagicDNS name is kept on the token row
  (new column `tokens.relay_node`) and reaches the verified token, and the caller tag gains
  `:n=<node>`, the node's machine name (the first label, `claude-cloud-…` for a cloud
  sandbox). It fills whatever room the rest of the tag leaves under 63 bytes, keeping the end
  of the name, where a sandbox's own suffix sits, when it does not all fit. The database, the
  `action_calls` row, the audit event and the Writes and Activity views therefore name the
  session behind a write without a join through the audit log. Tokens from the token endpoint,
  and relay tokens issued before the upgrade, keep the tag they had, with no `n=`.

### Upgrading

Schema migration 8 adds the nullable `tokens.relay_node` column. An earlier release refuses to
start on the migrated database (OPS-8): to go back, stop the service and drop the column and the
migration's row, or restore the pre-upgrade backup, before starting the older release.

## [0.1.0-rc.33] - 2026-11-13

### Added

- ACT-131, ACT-132, ACT-133: **every `sql` call now tells the database who made it.** Each
  `tools/call` gets a caller tag, `vg:<client>:<operator>:t=<token id>[:s=<session>]`, built
  from the OAuth client name, the operator who approved the consent, the MCP-13 token id and,
  when the client sends one, the hash of its `Mcp-Session-Id`; never from a credential, and at
  most 63 bytes. A PostgreSQL statement runs with it as `application_name` and
  `app.actor_id`, both set transaction-locally (`set_config(…, true)`) after `BEGIN`, so a
  trigger or column default can record it and a reused connection never carries it into
  another call. A SQL Server write sets `actor_id` with `sp_set_session_context` around the
  statement, best effort. The `action_calls` row (new column `caller_tag`), the audit event
  (`details.callerTag`), the export (`callerTag`) and the Writes and Activity views record the
  same tag, so a write found in a database leads straight to the call that made it.

### Upgrading

Schema migration 7 adds the nullable `action_calls.caller_tag` column. An earlier release
refuses to start on the migrated database (OPS-8): to go back, stop the service and drop the
column and the migration's row, or restore the pre-upgrade backup, before starting the older
release.

## [0.1.0-rc.32] - 2026-11-13

### Fixed

- ACT-107: **the code sidecar could be killed for running out of memory, and code tools then
  stalled.** The memory budget was applied only when the next index was loaded, never when a
  query ended, and the indexes a query read were exempt. A search across several large
  repositories therefore left all of them, and their merge, loaded at once, well beyond
  `max_memory_bytes`, until some later load trimmed them; a build child started meanwhile (a
  stale index is rebuilt in the background) pushed the process past its memory limit. Every
  restart dropped every loaded index, so the next calls answered `index_unavailable` or took
  minutes to load them again. The sidecar now makes room before each load or merge from what
  the query does not read, and once the query has answered drops the least recently used until
  the budget holds again, keeping the most recently used variant even when it alone is larger.

### Upgrading

No new setting. A deployment that raised `max_memory_bytes` to work around these restarts can
return it to the default of 1 GiB.

## [0.1.0-rc.31] - 2026-11-10

### Security

- **Metadata tools also withhold text custom fields whose values carry a credential.** A text
  field named, say, `Custom Field 1` that holds `Server=…;Password=…` or
  `postgresql://user:pass@host` was printed by `search_items` (live and trashed items alike)
  and `get_item`, because MCP-18 judged only the name. Such a field is now reported with
  `value: null` and `redacted: true` and listed under `secrets.redacted_text_fields`, whatever
  its name, when its value holds a `key=value` or `key: value` pair with a secret-looking key
  and a non-empty value (connection, PostgreSQL keyword, SAS and query strings, JSON, HTTP
  headers), an address with a password (`scheme://user:pass@host`, `user:pass@host`,
  `user/pass@host`), a PEM private key, or more than 8,192 characters. `get_secret`
  `custom.<name>` still reads it, audited (spec 6.3, MCP-18).

### Upgrading

No schema change and no new setting. Rolling back to rc.30 needs only the previous binaries.

## [0.1.0-rc.30] - 2026-11-10

### Security

- **Metadata tools withhold text custom fields whose names look secret.** `get_item`,
  `search_items` and the item that `create_item` and `update_item` return now report such a field with
  `value: null` and `redacted: true`, and `get_item` lists it under
  `secrets.redacted_text_fields`, as hidden fields already were. A name looks secret when it
  contains secret, password, passwd, pwd, token, apikey, private, credential or connection
  string, or has key, pat or conn as a whole word, ignoring case and separators. Read the value
  with `get_secret` `custom.<name>`, which is audited (spec 6.3, MCP-18).

### Upgrading

No schema change and no new setting. Rolling back to rc.29 needs only the previous binaries.

## [0.1.0-rc.29] - 2026-11-09

### Added

- **Access tokens for `/mcp` from the credential relay.** With `VAULTGATE_RELAY_MCP_CLIENT` set to
  a connected client's id, an admitted tailnet node can `POST /mcp/token` for an ordinary
  one-hour access token under that client's live consent, with no refresh token, so many agent
  sandboxes can use `/mcp` at once without sharing a rotating refresh family. The token carries
  every scope (the enabled set still applies) and stays bound by the client's grants and target
  policy, ends when the consent is revoked, and every
  issue is audited with the node name (spec 15.5a, RELAY-14 to RELAY-16;
  [guide](docs/guides/credential-relay.md#access-tokens-for-mcp)).

### Upgrading

No schema change. The route is off until `VAULTGATE_RELAY_MCP_CLIENT` is set; rolling back to
rc.28 needs only the previous binaries, and any relay token already issued expires within the
hour.

## [0.1.0-rc.28] - 2026-11-05

### Added

- Per-client read-only connection grants, enforced before credential access
  and reflected in target listings, without reducing other clients' access.

### Upgrading

Schema migration 6 adds the per-client ceiling. Take a pre-upgrade database
backup: rolling back to rc.27 requires restoring it as well as the previous
binaries. Remove any new grant before rollback; older builds cannot enforce
its read-only ceiling.

## [0.1.0-rc.27] - 2026-11-02

### Added

- **Connecting ChatGPT, and a ChatGPT plugin package.** A new guide covers adding vaultgate in
  ChatGPT as a custom MCP server ([guide](docs/guides/connect-chatgpt.md)).
  `deploy/chatgpt-plugin/` holds the server connection, a skill that steers ChatGPT to actions
  rather than `get_secret`, and the vaultgate icon, and `scripts/chatgpt-plugin.sh <public-url>`
  builds the ZIP that ChatGPT uploads for one deployment.

### Fixed

- OAUTH-5: **ChatGPT can sign in.** Its client metadata document lists `none` and
  `private_key_jwt` in `token_endpoint_auth_methods_supported` and names `private_key_jwt` as its
  singular `token_endpoint_auth_method` preference (MCP SEP-3149). vaultgate read the singular
  field as binding and refused the document with `invalid_client`. A document's supported list
  now decides, and must include `none`; the singular field is checked only when there is no list.

## [0.1.0-rc.26] - 2026-10-26

### Added

- MCP-17: **`update_item` edits custom fields.** `set_fields` writes values by exact field name,
  creating a missing field (`hidden` unless `kind` is `text` or `boolean`); `rename_fields` renames
  fields, keeping their kinds and values; `remove_fields` deletes fields. A field's kind never
  changes in place, so a hidden value cannot be made readable; an ambiguous or conflicting edit is
  refused with `invalid_item` and changes nothing. Writing a non-empty hidden value needs
  `vault:reveal` as well, as an explicit password does.

### Security

- The code sidecar's locked runtime dependencies take `certifi` 2026.10.23 (PYSEC-2026-4320, fixed
  in 2026.10.19) and `filelock` 4.2.4 (CVE-2026-112907, CVE-2026-112913 and CVE-2026-112940, fixed
  in 4.2.1), which CI's `pip-audit --strict` gate now requires.

### Changed

- RELAY-13: **the credential relay's `/sync` syncs the vault.** It was acknowledged without
  touching the vault, so a change made outside vaultgate stayed invisible to relay callers and to
  vaultgate's own tools until the next scheduled sync (`VAULTGATE_BW_SYNC_INTERVAL`, 15 minutes by
  default). It now asks for the operator's own sync (VAULT-19), answers once that sync has
  finished, and answers `503` or `500` when it fails. Relay callers together start at most one
  sync every 10 seconds; a request inside that window shares the sync already started.

- QG-10: **the release workflow can be started by hand** (`workflow_dispatch`, input `version`).
  It checks that `main`'s head is the `chore(release): vX.Y.Z` commit and that `package.json`
  carries that version, creates the annotated `vX.Y.Z` tag itself, then builds, signs and
  publishes as before. A session that cannot push tags can now cut a release; pushing the tag
  still works.

## [0.1.0-rc.25] - 2026-10-14

### Added

- RELAY-12: **`VAULTGATE_RELAY_ALL_ITEMS`**, a whole-vault scope for the credential relay. Items in
  a personal vault belong to no collection, so a collection scope cannot reach them; with this set,
  every live login and secure note is in scope, whatever its organisation or collections. It is
  the widest setting, and start-up logs a warning while the relay listens with it.

## [0.1.0-rc.24] - 2026-10-14

### Added

- Spec 15, ADR 0009, RELAY-1 to RELAY-11: **the credential relay**, an opt-in, read-only,
  `bw serve`-compatible HTTP listener for programs on tagged Tailscale nodes that need a secret's
  value in their own process. It answers `/status`, `/list/object/items`, `/object/item` and
  `/object/{username,password,notes,totp,uri}` (and acknowledges `/sync`), so a client of a local
  `bw serve` switches by changing one URL. Each caller is named by the local Tailscale daemon's
  `whois` from the socket address and served only if its node carries a tag in
  `VAULTGATE_RELAY_TAGS`, routes for no address but its own (a subnet router or exit node never
  is), and owns the address it connected from; requests with an `Origin`, or whose `Host` is not
  the listen address, are refused. Only logins and secure notes in `VAULTGATE_RELAY_COLLECTIONS`, or listed in
  `VAULTGATE_RELAY_ITEMS`, exist for it; everything else is answered as missing. TOTP seeds are
  never returned. Every request is audited in the new `relay` category with the node name, and
  each node is limited to 300 requests a minute. Off unless `VAULTGATE_RELAY_LISTEN` is set; a
  bind that fails before the tailnet is up is retried, never fatal. Guide:
  `docs/guides/credential-relay.md`.

## [0.1.0-rc.23] - 2026-09-29

### Removed

- **Breaking**, spec 13 §13.8, ADR 0007 (amended): **vaultgate no longer asks anyone to approve a
  call.** The per-target `policy.confirm_writes` and the MCP form-mode elicitation behind it are
  withdrawn (ACT-41 to ACT-49 and ACT-76, numbers not reused). The clients in use could not answer
  it — a client on the 2025 wire can never be asked under the stateless handler of MCP-1 — so a
  target that required it refused every write to them, while their own approval, which does work,
  had already been given. Approval is now the agent's client's alone: Claude Code, for one, asks
  before it runs a tool its permission settings do not allow, keyed on the annotations every
  actions tool carries (`readOnlyHint: false` on anything that can change something). A call the
  grant, the scope and the policy allow now runs at once, on every target: **before upgrading,
  narrow the policy of any target that relied on the confirmation to hold writes back.** A policy
  stored with `confirm_writes` still loads, the key dropped; the `confirmation_*` error codes are
  gone; `action_calls` keeps its `elicitation` and `confirmation_nonce` columns for the history,
  written `not_required` and `NULL` from now on, and the audit export still carries both.
- The console: the **Confirm writes** checkbox leaves every connection form, and **Unexpected
  writes** becomes **Writes** (`/account/actions/writes`; the old `/account/actions/unexpected`
  address is gone), listing every call that changed something. The weekly counts and the sidebar
  badge of unconfirmed writes go with it, and a connection's badge reads "Can change things" or
  "Reads only".

### Added

- ACT-121 to ACT-123: **an `http` destination may bring its own certificate trust**, for an
  internal API whose certificate no public authority signed — the Proxmox VE API, whose nodes'
  certificates the cluster's own authority signs, for one. `certificate_sha256` pins the leaf
  certificate (the connection is held until it matches, so nothing is written to a host that
  fails it); `ca_pem` trusts one or more PEM certificates of a private authority, with the host
  name still checked. Either replaces the system store for `base_url`'s origin only — each
  redirect hop included, a token exchange never — on `https://` only, one or the other. The form
  gains **Certificate fingerprint (SHA-256)** and **Certificate authority (PEM)**, and the
  target's page says which trust is in use.
- Spec 14.3a, ACT-124 to ACT-130: **the `oauth2` credential mode of the `http` connector**:
  vaultgate obtains the access token itself from any OAuth 2.0 token endpoint, by the
  client-credentials or the refresh-token grant, with the client authenticating in the form or by
  HTTP Basic, and sends it as `<name>: <prefix><token>` (`Authorization: Bearer` by default). It
  shares `graph`'s response rule, cache and write-back of a rotated refresh token; `graph` stays
  as its Microsoft Graph preset. The token endpoint is `https://` only, checked at save like a
  destination host and resolved under the private-range rule on every exchange; the access token
  is redacted as `[redacted:oauth2.access_token]`. Power BI, Microsoft Fabric, Azure Resource
  Manager, Graph in a national cloud, Zoho Books (whose `Zoho-oauthtoken` prefix and `200`
  refusal it handles), HubSpot and Xero are worked through in the new guide,
  [HTTP targets](docs/guides/http-targets.md), which also takes in the Microsoft Graph section of
  the actions guide.

### Changed

- M16: **the plan and the specification record the `code` connector as landed**, with the live
  exit of `docs/PLAN.md` met on 0.1.0-rc.22: a real MCP client's searches, related-code queries,
  read, `pr:<n>` search and snippet sizes matched `semble`'s own MCP server over the same commits.

## [0.1.0-rc.22] - 2026-09-27

### Fixed

- ACT-107, ACT-113, ACT-117: **the code sidecar chunked every file by lines, not along its
  syntax tree.** `semble` extracts each tree-sitter grammar from its `semble-grammars` wheel into
  a cache directory the first time it needs one, and the sidecar points every cache below
  `/dev/null`, so the extraction failed and `semble` quietly fell back to cutting files into runs
  of lines for every language. Every index the sidecar built was chunked that way, and so its
  results differed from `semble`'s own MCP server over the same commit. Its parity test missed
  it because it computed `semble`'s answers inside the sidecar's own process, where they were
  chunked by lines too. The grammars are now extracted ahead of time, and checked against the
  wheel's SHA-256 digests, by `python3 -m vaultgate_code.grammars --dest DIR`: in the image
  build, into `/opt/vaultgate-code/grammars`. `serve` takes the directory as `--grammars DIR` (or
  `VAULTGATE_CODE_GRAMMARS`), which is now required. It only reads the directory, and it refuses
  to start unless every grammar is intact and loads. A build that cannot load a grammar now fails
  instead of chunking by lines. Each index records its `semble-grammars` version and an index
  format, so every index built before this release counts as absent. Each one is rebuilt from its
  snapshot the next time a query needs it, without downloading the repository again. `GET
  /v1/health` reports the number of grammars loaded as `grammars`. The parity test now runs
  `semble` in a separate process with an ordinary environment, over files longer than one chunk.
- ACT-114: **`install.sh --with-code-sidecar` installs the grammars with the sidecar.** It
  extracts and verifies them into `/opt/vaultgate-code/<version>/grammars`, read-only to the
  service, and the unit passes `--grammars`. Re-run the installer to upgrade; nothing else changes.
- ACT-6, ACT-118: **Check without saving no longer shows zod's wording.** Choosing the token field
  and pressing Check before a repository is chosen, the step that lists the repositories, showed
  "destination.repository: Invalid input: expected string, received undefined"; a missing value
  now reads as the field's own sentence followed by "required", on the Check card as on the form.

## [0.1.0-rc.21] - 2026-09-26

### Added

- ACT-106, ACT-113, ACT-117: **the `code` connector's sidecar**, under `sidecars/code/`: Python
  3.12 and `semble` 0.6.1 as a library, locked by hash with `uv`, and the embedding model pinned by
  revision and SHA-256. It extracts archives under the hostile-archive rules, builds indexes in a
  child process under disk and memory caps, and serves the protocol of
  [`sidecars/code/PROTOCOL.md`](sidecars/code/PROTOCOL.md) over a Unix socket or TCP, with no
  credential and no network. Its own suite holds 100% coverage; CI also builds and boots its image.

- M16, spec 14.8, ADR 0008: **the `code` connector: Semble code search over GitHub
  repositories**, with the arguments, defaults, ranking, snippet rule and multi-repository
  prefixes of `semble`'s own MCP server. A _Semble connection_ is one repository, a ref (the
  default branch when empty) and the vault field holding a read-only token, or none for a public
  repository. `code_search`, `code_find_related` and `code_read` (scope `actions:code`) take
  `repo`, a connection name or a list of up to ten, and an optional `ref`: a branch, a tag, a
  commit or `pr:<n>`, which resolves through `refs/pull/<n>/head` and so needs only
  `Contents: read`. vaultgate resolves the ref, downloads that commit's archive from GitHub
  through its pinned transport (the token to `api.github.com` only, one redirect to
  `codeload.github.com` without it) and streams it to the sidecar, which never sees a token; the
  first call on a commit waits for its index (ACT-103 to ACT-117). Every call is audited per
  repository, every build as `actions.code_index_built` or `actions.code_index_failed`, and the
  canary suite covers every tool result, audit row and log line.
- ACT-115, ACT-119, ACT-120: **the console's Semble · GitHub code search kind**. Add connection
  offers it as its own card and the Connections list groups it. Its form takes the repository from
  a list of every repository the chosen token can read (or a typed `owner/name`), a token field
  that defaults to `password`, lists hidden custom fields and offers **No token**, the content
  types, include and exclude patterns, whether `code_read` and a per-call ref are allowed, and the
  caps. **Check without saving** also asks GitHub whether the token can read the repository and
  shows its default branch and visibility. A connection's page gains an **Index** card (its
  snapshots, indexes, skip counts, the last ref resolution, build and failure) and **Rebuild
  index**, which needs the operator session but not re-authentication.
- ACT-114: **the sidecar in every placement.** `install.sh --with-code-sidecar` installs it as
  `vaultgate-code.service` under its own user, from a release bundle verified like the core
  tarball, with a virtual environment built from the hash-locked requirements and the model checked
  file by file; the unit has no network (`PrivateNetwork`, `IPAddressDeny=any`,
  `RestrictAddressFamilies=AF_UNIX`), full systemd sandboxing (`systemd-analyze security` scores
  it 0.3) and a socket only its group, which vaultgate's user joins, may open. Once installed, the
  installer upgrades it with the core. Compose has the optional `code` profile on an `internal`
  network, and the Azure template a `deployCodeSidecar` option that deploys a separate
  internal-ingress Container App. Each release publishes the signed `vaultgate-code` image and
  `vaultgate-code-<version>.tgz`, and attests the build provenance of both tarballs.
- [Code search](docs/guides/code-search.md), a new guide: the token, the sidecar, adding and
  granting a Semble connection, the tools, parity with `semble`'s MCP server and its two gaps
  (local paths and forges other than GitHub), and operating the index.

### Changed

- ACT-5: **the console calls a target a _connection_ rather than a _computer_**, since most
  targets are databases, APIs and servers. The sidebar entry, page titles and breadcrumbs read
  **Connections**; the button reads **Add connection**, and the list, its empty state, the
  notices, the create and edit forms, the target's page (**Delete connection**), the Agents page's
  **Who can use what** matrix, the Activity page and the guides and spec say _connection_ where
  they said _computer_. Nothing an operator or a script depends on moves: the routes under
  `/account/actions`, their query parameters and form fields, the audit event names and the
  spec's word _target_ are unchanged.

- ADR 0008, spec 14.8: **the planned `code` connector now matches `semble`'s own MCP server**, so
  a hosted agent searches the operator's GitHub repositories the way a local agent searches its
  checkout. `code_search` and `code_find_related` take `repo` (a connection name or a list of
  them, searched together with `semble`'s path prefixes), `top_k` (default 5), `content`
  (`code`, `docs`, `config` or `all`, per call, within the policy) and `max_snippet_lines`
  (`0`, `N` or `null`), and return `semble`'s own result fields; a call may name a `ref`,
  including `pr:<n>`. The first call on a commit waits for its index, indexes are kept per
  connection, commit and content selection under the sidecar's disk and memory caps, and the
  sidecar gains a systemd placement on a Unix socket in a private network namespace. The
  connector moves to its own file, [14a](docs/spec/14a-code-connector.md), with two new
  requirements for the console's repository picker and GitHub check (ACT-119, ACT-120) and two
  new error codes, `ref_not_found` and `chunk_not_found`.

- The changelog's 0.1.0-rc.7 to 0.1.0-rc.9 sections moved verbatim to
  [`docs/changelog-archive.md`](docs/changelog-archive.md), so `CHANGELOG.md` keeps room inside
  the 64 KiB file gate for the M16 entries.

## [0.1.0-rc.20] - 2026-09-25

### Added

- OAUTH-18: **the consent page offers the scopes the client did not ask for.** Claude on
  claude.ai follows the `WWW-Authenticate` challenge's `scope` hint and so requests `vault:read`
  alone, which left the operator no way to grant it an `actions:*` scope. Every other scope the
  deployment enables is now listed unticked under **Not requested**, and whatever the operator
  ticks is granted.

## [0.1.0-rc.19] - 2026-09-25

### Fixed

- ACT-57: **a PostgreSQL or SQL Server target in `verify-full` mode failed every call with
  `tls_error`** when its certificate authority was pasted into the console. The field was a
  single-line box, and a browser strips the line breaks from what is pasted there, so the stored
  PEM could not be read. The field is now a text area, and a save or check refuses a certificate
  authority that does not parse as PEM certificates, so the mistake shows at once rather than at
  the first call.

## [0.1.0-rc.18] - 2026-09-25

### Fixed

- OAUTH-7: **Claude Code could not sign in.** Its client metadata registers
  `http://localhost/callback` and it listens on a port chosen per sign-in, but the RFC 8252
  variable-port exception covered only `127.0.0.1` and `[::1]`, so the request was refused with
  `redirect_uri is not registered for this client`. The exception now covers `localhost` too, still
  only between URIs naming the same host, path and query.

## [0.1.0-rc.17] - 2026-09-25

### Fixed

- OAUTH-19, ID-19: **Allow on the consent page did nothing in a real browser.** The page's
  `form-action 'self'` also governs the redirects a form submission follows, so Chromium blocked
  the decision's `302` to the client (reporting the page's own URL), the code never reached the
  client, and a second press found the request spent (`this authorization request has expired`).
  The consent page now allows exactly its request's redirect origin in `form-action`; every other
  page keeps the strict policy.

## [0.1.0-rc.16] - 2026-09-25

### Fixed

- OAUTH-9, OAUTH-11: Claude could not connect. Its hosted client metadata document lists
  `urn:ietf:params:oauth:grant-type:jwt-bearer` beside `authorization_code` and `refresh_token`,
  and vaultgate refused the whole document with `invalid_client`. A grant type vaultgate does not
  offer is now dropped instead, in a hosted document and in a dynamic registration alike; the
  document must still list `authorization_code`, and the token endpoint still honours only the
  two grants it advertises.
- ID-25: the installer's closing message, the two environment examples, `llms.txt` and the Azure
  template's field descriptions still sent operators to "the account page" to connect the vault;
  since 0.1.0-rc.15 that is the console's Vault page, and they now say so.

## [0.1.0-rc.15] - 2026-09-24

### Added

- ACT-118: **checks as you go.** **Check without saving** on the create and edit forms runs every
  save-time check and saves nothing. It shows the address each host would be pinned to or why it
  is refused, whether the vault item is there, each mapped field on it (a secret one sealed), and
  every other problem, also beside its field. Unlike a save, it does not stop at a taken name.
  **Check now** on a computer's page runs the same checks on the saved computer at any time, so a
  moved DNS record or a changed vault item shows before an agent's call fails.
- ACT-1, ACT-2: **the address can come from the vault item.** Beside the address field, the form
  offers the item's login addresses and text fields; a host field takes the host and any port, a
  URL field a full `http://` or `https://` URL. On a new computer the first is chosen while nothing
  is typed. The address is copied into the computer when it is saved, so the private-range check
  and every confirmation stay bound to that address and a later change in the vault does not move
  it. A typed address that differs from the chosen one is refused rather than overridden.
- ACT-4, ACT-5: **choose the vault item by searching, and its fields from a list.** After the
  kind, **Add computer** asks which vault item signs in: search by name, username or address, or
  paste an id. Each result shows the item's login name, first address and fields, a secret field
  as a sealed chip bearing only its name. The form then offers the item's own fields for every
  mapping (the login name, the password, a key, a custom field), never their values, and flags a
  default the item does not carry. **Choose another item** on the edit page runs the same search.
  The vault is read for these steps only inside the password window, and only its metadata.
- VAULT-19, ID-25: **Sync now** on the Vault page syncs the vault at once instead of waiting
  for the next scheduled sync, so a change made in Bitwarden reaches agents straight away. It is
  offered while the vault is ready, needs the usual form checks but no password confirmation,
  joins a sync already running rather than starting a second, and records
  `vault.sync_requested`. The log's `vault synced` line says `kind: manual` for it.
- ID-19, ACT-5: **an operator console with a sidebar.** Every page a signed-in operator sees now
  shares one frame: a sidebar with **Computers** (one entry per kind, with counts), **Agents**,
  **Activity** and **Vault**, an **Add computer** button, the vault's state and the operator; a
  top bar with the breadcrumb and how long editing stays unlocked; and the page. The account page
  is split into pages of their own: `/account/agents` (connected agents, and a matrix of which
  agent may use which computer), `/account/activity` (recent calls, unexpected writes, audit
  export), `/account/vault` (the connection) and Account & security at `/account`. The Computers
  page groups targets by kind (SQL Server, PostgreSQL, Windows · WinRM, Linux · SSH, HTTP APIs,
  Microsoft Graph) and shows the vault item and fields each signs in with, secret fields as a
  sealed chip bearing only the name. **Add computer** chooses the kind first and fills in its
  defaults; a computer has a page of its own and a separate edit page. `GET /account/unlock`
  confirms the password for the page you were on and brings you back (ID-15). Still no
  JavaScript and one stylesheet, now with a dark scheme and stacked tables at phone width; type
  uses the system's fonts, since the CSP loads none.

### Changed

- ID-23: `/` and a sign-in with no return path lead to the Computers page when the actions layer
  is on, and to Agents otherwise, rather than to `/account`.
- ACT-9: grants are managed from each computer's page and from the Agents page's matrix; an
  agent's card lists its computers as links rather than carrying its own grant forms.
- ID-26: a signed-in operator with no e-mail address yet is sent to set one from every console
  page, the Computers pages included.

- ACT-92: the planned `browser` sidecar is deployed on Azure as a separate Container App with
  internal-only ingress, not as a second container of vaultgate's app. The containers of one app
  share a network namespace, and `bw serve` listens unauthenticated on that loopback, so a
  Chromium compromised by a hostile page could have reached the whole vault. This is the same
  rule ADR 0008 set for the `code` sidecar. T39 now covers both sidecars. Specification only;
  the connector lands with M15.

## [0.1.0-rc.14] - 2026-09-24

### Fixed

- ID-18, ID-19: **browser sign-in and consent were refused with a bare `403 Forbidden`.** Every
  page was served with `Referrer-Policy: no-referrer` (Hono's `secureHeaders` default), and under
  that policy a browser sends `Origin: null` on a form POST, which the origin check compared with
  the public URL and refused. Reproduced in Chromium 153 against the reference deployment; the
  suite never saw it because its browser double always sends a real `Origin`. Pages now send
  `Referrer-Policy: same-origin`, so a same-origin POST carries its origin and nothing leaks
  cross-origin, and an `Origin: null` is treated as absent so the browser-set
  `Sec-Fetch-Site: same-origin` decides (a cross-site `null` is still refused).

## [0.1.0-rc.13] - 2026-09-24

### Added

- ADR 0008 and spec 14.8 specify a seventh actions connector, `code`, planned for M16. It lets
  an agent search and read a private GitHub repository through `code_search`, `code_find_related`
  and `code_read` under a new `actions:code` scope, without holding the repository token.
  vaultgate resolves the ref and streams that commit's archive to a new optional sidecar, which
  builds a `semble` index in its own container with no credential and, in Compose, no route out.
  Spec 13 and 13a gain the scope, the tools, the configuration, the error codes, migration `005`
  and the amended non-goals. The threat model gains the snapshot as an asset and T38 to T44.
  `PLAN.md` gains M16.

### Changed

- The documentation leads with what vaultgate is now for: letting hosted agents use the
  credentials in a Bitwarden vault without ever seeing them, so no secret reaches the model's
  context or the chat transcript. The README, spec 01 (purpose and design principles 1 to 3 and
  6), the comparison page (a row for using a credential without seeing it; the command-execution
  row and the "secret injection" caveat restated against ADR 0007), the FAQ, the security model,
  `llms.txt`, `PLAN.md` and the `server.json` and `package.json` descriptions now describe the
  actions layer as the primary path and the vault tools as the audited fallback. Principle 6 now
  names the optional `browser` sidecar (ACT-91) that it previously ruled out. No behaviour
  changes.
- MCP-16: the instructions an agent receives when it connects now depend on its token. A token
  that holds an `actions:*` scope, on a deployment with the actions layer enabled, is told to
  list its targets and act through them, and to prefer an action to `get_secret` so that a
  credential it only needs to use never enters the conversation. Every other token gets the
  previous text unchanged.

## [0.1.0-rc.12] - 2026-09-24

### Added

- **`winrm` targets speak NTLMv2 over `Negotiate`, and it is now the default** (spec 14 §14.6,
  ACT-89). A stock Windows 10 or 11 machine runs one listener — HTTP on 5985, no certificate —
  with `Basic` disabled and `AllowUnencrypted` set to `false`, and answers `POST /wsman` with
  `401 WWW-Authenticate: Negotiate`. vaultgate now speaks exactly that, so **no change to the
  Windows host is required**: the password never crosses the network (NTLM answers a
  server-chosen challenge), and every SOAP message is sealed and signed with a session key
  derived from the exchange and wrapped in the MS-WSMV `multipart/encrypted` form, which is what
  `AllowUnencrypted=false` demands. Over `https://` the transport already encrypts and the
  envelope is sent as it is, with the ACT-57 certificate pin unchanged. NTLM authenticates the
  connection, so one socket carries the handshake and all six exchanges of a call.
- `destination.auth` on a `winrm` target: `negotiate` (new, the default) or `basic`, which is
  kept for a listener whose owner has deliberately enabled it. `basic` on an `http://` URL is
  refused at save — it is the one combination that really does send the password in the clear,
  and `negotiate` exists for that endpoint. The account may be a bare local name, `DOMAIN\name`
  or a user principal name.
- `src/crypto/md4.ts` and `src/crypto/rc4.ts`. **Both are broken primitives, and neither protects
  anything on its own; they are here because NTLM is defined in terms of them** — the NT hash is
  `MD4(UTF-16LE(password))` and `SEAL` is RC4 — **and OpenSSL 3 removed both from its default
  provider, so `node:crypto` cannot supply them.** What the exchange rests on is the
  challenge-response construction and the per-connection session key. vaultgate hashes nothing of
  its own with MD4 and encrypts nothing of its own with RC4; stored secrets still use
  AES-256-GCM. Each file says so at the top, ACT-89 records the reasoning, and each is proved
  against its own specification's vectors (RFC 1320; the published RC4 vectors) rather than
  against another implementation. The NTLMv2 responses, the four derived sub-keys and the message
  signature are proved against the worked example in MS-NLMP 4.2.4.
- Every byte of a challenge and of a `multipart/encrypted` reply is read as strictly as the XML
  reader reads a SOAP response (T33): bounds-checked offsets and lengths, a capped attribute
  list, the sealed payload located from the declared length rather than by hunting for a boundary
  inside bytes the destination chose, and anything malformed refused as `upstream_error` rather
  than worked around. A signature that does not verify fails the call; an answer sent in the
  clear where the exchange requires encryption is refused rather than read.
- `KeptConnection` in `src/net/`: one socket held across the requests of an authenticated
  session, released when the session ends. It now also remembers the leaf certificate its peer
  presented, which is the only place a later layer can read one.
- **`winrm` targets on an `https://` endpoint bind their NTLM exchange to the TLS connection**
  (spec 14 §14.6, ACT-89, threat T35). Nothing in an NTLM exchange names the channel it travels,
  so an attacker able to terminate TLS in front of the destination could relay the handshake and
  sign in as the operator's account elsewhere. The authenticate message now carries the RFC 5929
  `tls-server-end-point` channel binding in `MsvAvChannelBindings`: the leaf certificate the
  socket's peer actually presented, digested with SHA-384 or SHA-512 where the certificate is
  signed with one and SHA-256 otherwise, marshalled into the `gss_channel_bindings_struct` and
  MD5'd as MS-NLMP requires. Windows verifies it at its default `CbtHardeningLevel` of `Relaxed`,
  so there is **nothing to configure on the host**. A plain `http://` endpoint has no channel to
  bind to and sends no such attribute, which is correct — there the mitigation is that such a
  destination must be `internal: true` (ACT-56).
- The threat model covers the NTLM path: relay (T35), offline cracking of a captured exchange
  (T36) and the protocol-mandated weak primitives (T37), plus an on-path attacker to a
  destination, the MIC's dependence on the server's `MsvAvTimestamp`, and the accepted residual
  that NTLM is weaker than Kerberos. The actions guide now says plainly that a `winrm` account
  should be dedicated, low-privilege and given a long random password, for the same reason the
  `ssh` guidance insists on a restricted key.

### Fixed

- **The ACT-57 certificate pin did not take effect on the wire.** It was expressed as
  `agent: false` plus a `createConnection` in the request options, and Node ignores
  `options.createConnection` once a request has an agent — which `agent: false` gives it, a
  default agent whose sockets the system trust store verifies. A pinned destination presenting a
  self-signed certificate therefore failed with `DEPTH_ZERO_SELF_SIGNED_CERT` instead of being
  accepted by its pin, and one presenting a different CA-signed certificate would have been
  accepted by the store. The pin is now an agent of vaultgate's own whose `createConnection` is
  the corked, pin-checked socket, so the guard runs where it was always meant to. The existing
  test asserted the option shape rather than the mechanism Node uses, and was rewritten around
  the agent.

### Changed

- The `winrm` section of the actions guide is rewritten around `Negotiate`, since that is the
  path an operator will use; the `Basic` setup is kept as a short note for the case where someone
  wants it.
- The `winrm_run` tool description no longer says "over HTTPS", because it is no longer only
  HTTPS.
- **The actions guide now recommends an `https://` endpoint with the certificate pinned, and
  documents the plain listener as the fallback.** The previous ordering led with `negotiate` over
  `http://` because that is what reaches a stock host unmodified, which is right about
  reachability and wrong as security guidance: TLS covers the whole transport and authenticates
  the endpoint, where NTLM over 5985 seals the SOAP body and leaves the metadata in the clear.
  The usual objection — that the certificate will be self-signed, which makes the encryption
  theatre — is answered by `certificate_sha256`, and the guide now makes that argument rather
  than listing the options: the pin replaces the system store, is compared before anything is
  sent, and has no ignore-errors counterpart anywhere in the schema. The plain path keeps its
  section, including the measurement against an unmodified Windows 11 Pro machine that is the
  reason it exists, and what it does and does not protect is now stated explicitly.
- ACT-89 and the post-1.0 candidates in `PLAN.md` record Microsoft's phased removal of NTLM
  (deprecated June 2024; auditing today; IAKerb and a Local KDC in the second half of 2026;
  network NTLM blocked by default, which policy can still re-enable, in the next major Windows
  Server release) and name **Kerberos as the successor for `winrm`**, with IAKerb and the Local KDC as
  the trigger rather than a date. Nothing in the connector stops working: NTLM remains available
  by policy, and the blocking phase is a future server release.
- T37 and the header of `src/actions/connectors/winrm/ntlm/ntlmv2.ts` now cite RFC 6151 §2.3 for
  the HMAC-MD5 position — the attacks "do not seem to indicate a practical vulnerability when
  used as a message authentication code", and "it may not be urgent to remove HMAC-MD5 from the
  existing protocols", though a new design should not include it — because implementing an
  existing protocol is a stronger position than "the protocol made me". T37 also records why the
  CodeQL alerts are dismissed one at a time in public rather than filtered: a filter selects on
  query metadata rather than paths, so it would blind the whole repository to the rule, including
  a future misuse of MD5 somewhere it would matter.
- The guide warns that a remote PowerShell shell serialises its progress records as CLIXML on
  `stderr` while exiting 0 — `Get-ComputerInfo` emits several kilobytes of it — recommends
  `$ProgressPreference = 'SilentlyContinue'` where the target's policy allows the statement, and
  restates that `exit_code` is how a failure is told.

## [0.1.0-rc.11] - 2026-09-24

### Fixed

- VAULT-7: stopping vaultgate no longer logs a warning. The supervisor locks the vault on the way
  down, and by then the `bw serve` child is usually already gone, so the lock could not connect and
  was reported as `vault lock failed` at warning level on every upgrade — eleven times in the
  reference deployment's journal. A backend that has stopped cannot be locked and does not need to
  be, because its session went with the process, so that outcome is now recorded at information
  level as what it is. A vault that is reachable and refuses to lock is still a warning, because
  then something really did stay unlocked.

[Unreleased]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.40...HEAD
[0.1.0-rc.40]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.39...v0.1.0-rc.40
[0.1.0-rc.39]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.38...v0.1.0-rc.39
[0.1.0-rc.38]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.37...v0.1.0-rc.38
[0.1.0-rc.37]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.36...v0.1.0-rc.37
[0.1.0-rc.36]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.35...v0.1.0-rc.36
[0.1.0-rc.35]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.34...v0.1.0-rc.35
[0.1.0-rc.34]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.33...v0.1.0-rc.34
[0.1.0-rc.33]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.32...v0.1.0-rc.33
[0.1.0-rc.32]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.31...v0.1.0-rc.32
[0.1.0-rc.31]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.30...v0.1.0-rc.31
[0.1.0-rc.30]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.29...v0.1.0-rc.30
[0.1.0-rc.29]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.28...v0.1.0-rc.29
[0.1.0-rc.28]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.27...v0.1.0-rc.28
[0.1.0-rc.27]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.26...v0.1.0-rc.27
[0.1.0-rc.26]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.25...v0.1.0-rc.26
[0.1.0-rc.25]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.24...v0.1.0-rc.25
[0.1.0-rc.24]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.23...v0.1.0-rc.24
[0.1.0-rc.23]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.22...v0.1.0-rc.23
[0.1.0-rc.22]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.21...v0.1.0-rc.22
[0.1.0-rc.21]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.20...v0.1.0-rc.21
[0.1.0-rc.20]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.19...v0.1.0-rc.20
[0.1.0-rc.19]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.18...v0.1.0-rc.19
[0.1.0-rc.18]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.17...v0.1.0-rc.18
[0.1.0-rc.17]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.16...v0.1.0-rc.17
[0.1.0-rc.16]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.15...v0.1.0-rc.16
[0.1.0-rc.15]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.14...v0.1.0-rc.15
[0.1.0-rc.14]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.13...v0.1.0-rc.14
[0.1.0-rc.13]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.12...v0.1.0-rc.13
[0.1.0-rc.12]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.11...v0.1.0-rc.12
[0.1.0-rc.11]: https://github.com/adamrowles1996/vaultgate/compare/v0.1.0-rc.10...v0.1.0-rc.11
