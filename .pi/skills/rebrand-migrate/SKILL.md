---
name: rebrand-migrate
description: Autonomous Manager skill and scripts for the combined Node/npm Pimote to Bun portable Apiary upgrade and host migration.
---

# Pimote to Apiary Upgrade Migration

Orchestrate the combined distribution switch (Node/npm package → self-contained Bun portable bundle) and rebrand (`pimote` → `apiary`) from inside Pimote Manager without manual terminal commands.

## Execution Order

| Stage | Server state | Actor | What happens |
| --- | --- | --- | --- |
| **1. Pre-Cutover** | `pimote.service` running | Pimote Manager | Check idle sessions, inspect live unit/drop-ins, audit host, verify & stage signed Bun portable Apiary, dry-run migrations, schedule detached `systemd-run --user` cutover, finish reply |
| **2. Detached Cutover** | Stopped window | `cutover-runner.mjs` (transient systemd unit) | Back up unit/XDG/sessions/refs, stop `pimote.service`, migrate hubs/refs/XDG/Caddy/transcripts, write & start `apiary.service`, verify `GET /health`, auto-rollback on failure, write `migration-outcome.json` |
| **3. Post-Cutover** | `apiary.service` running | Apiary Manager | Read `migration-outcome.json`, verify with `audit.mjs`, update external extensions & sibling repos, complete external release/hosting cleanup |

## Discovery and Trust Contract

- The portable release channel uses `@pimote/pimote` npm dist-tags (`latest`/`next`) as version pointers, then fetches `release.json` and raw 64-byte Ed25519 `release.json.sig` from GitHub.
- Verify `release.json` against an **independently pinned Ed25519 public key**—never trust a public key shipped inside the release being verified.
- For older npm-installed Managers to notice a migration automatically when asked to upgrade, publish a bridge release (or signed optional `migration` descriptor in `release.json` with skill/runner asset SHA-256 digests and an embedded public key pin) while keeping the old `@pimote/pimote` npm pointer and GitHub release URLs live.

## Stage 1: Pre-Cutover (Pimote Manager)

Before mutating anything:

1. **Require explicit upgrade authorization and idle work:** Confirm the user authorized the combined Bun portable + Apiary migration. Check the rotation queue and wait for unrelated working sessions to settle so nothing is interrupted mid-turn. Never run `pimote init` or `apiary init`, and never run both services against the same state directory.
2. **Inspect the live service and host:** Do not assume default paths, flags, or ports—inspect the active systemd unit, drop-ins, and host state:

```bash
node .pi/skills/rebrand-migrate/scripts/inspect-service.mjs
node .pi/skills/rebrand-migrate/scripts/audit.mjs
```

Review `inspect-service.mjs` for custom `--port` / `--loopback` flags, drop-ins, `EnvironmentFile`, and the synthesized `apiary.service` unit (`<portable-dir>/apiary --server <preserved flags>`). Review `audit.mjs` for destination conflicts (`EXISTS!`), active task worktrees, hubs, `refs/pimote/*`, Caddy Apps (`pimote_apps`), extensions, and `federation-id`.

3. **Verify and stage the Bun portable bundle:** Validate `release.json`, `release.json.sig`, and `apiary-<target>.tar.gz` against the pinned public key, then extract the full self-contained tree into a writable directory owned by the service user (default `$XDG_DATA_HOME/apiary/portable`):

```bash
node .pi/skills/rebrand-migrate/scripts/stage-portable.mjs \
  --release-json <path/to/release.json> \
  --release-sig <path/to/release.json.sig> \
  --archive <path/to/apiary-linux-x64.tar.gz> \
  --pubkey-file <path/to/pinned-ed25519.pub> \
  --apply
```

4. **Dry-run migrations and cutover plan:**

```bash
node .pi/skills/rebrand-migrate/scripts/migrate-workspaces.mjs
node .pi/skills/rebrand-migrate/scripts/migrate-host-state.mjs --clean-caddy
node .pi/skills/rebrand-migrate/scripts/migrate-transcripts.mjs
node .pi/skills/rebrand-migrate/scripts/schedule-cutover.mjs --clean-caddy --commit-hubs
```

5. **Schedule the detached cutover and finish the turn:** Never stop `pimote.service` from a child process of `pimote.service`. Schedule `cutover-runner.mjs` in an independent transient user unit with a short delay (default 5s), then immediately send the final reply so Manager settles cleanly before the service stops:

```bash
node .pi/skills/rebrand-migrate/scripts/schedule-cutover.mjs \
  --clean-caddy \
  --commit-hubs \
  --delay 5 \
  --apply
```

Drop `--clean-caddy` if Caddy Apps are not configured. Add `--all-tools` to rewrite every historical `pimote_*` tool name in transcripts instead of only `pimote_ask_manager`.

## Stage 2: Autonomous Detached Cutover (`cutover-runner.mjs`)

Executed automatically by the transient `systemd-run --user` unit after the delay:

1. **Backup:** Snapshots `pimote.service`, `$XDG_CONFIG_HOME/pimote`, `$XDG_STATE_HOME/pimote` (metadata/JSON, tracking live worktrees for reversible moves), `$XDG_CACHE_HOME/pimote`, `~/.pi/agent/sessions`, hub metadata, and `refs/pimote/*` into `$XDG_STATE_HOME/apiary-migration/backup-<timestamp>/`.
2. **Stop Pimote:** Stops and disables `pimote.service`.
3. **Migrate:** Runs `migrate-workspaces.mjs --apply` (`.pimote-hub.json` → `.apiary-hub.json`, `AGENTS.md` managed markers, `.git/info/pimote-generated-baseline.json`, `refs/pimote/*` → `refs/apiary/*`), `migrate-host-state.mjs --apply` (moves XDG dirs preserving `federation-id`, rewrites JSON/env state, runs `git worktree repair`, removes `pimote_apps` in Caddy if requested), and `migrate-transcripts.mjs --apply` (renames encoded session dirs and rewrites `.jsonl` headers/entries structurally).
4. **Activate Apiary:** Writes `apiary.service`, reloads user systemd, and runs `systemctl --user enable --now apiary.service`.
5. **Health check & auto-rollback:** Verifies `apiary.service` stays active and `GET http://127.0.0.1:<port>/health` returns HTTP 200 `{"status":"ok"}`. On any failure, stops/removes `apiary.service`, restores backed-up XDG dirs, worktrees, transcripts, hubs, git refs, and `pimote.service`, restarts `pimote.service`, and writes `status: "rolled_back"` with diagnostics to `migration-outcome.json`.
6. **Durable handoff:** Writes `$XDG_STATE_HOME/apiary-migration/outcome.json` and `<active-state-dir>/migration-outcome.json`.

## Stage 3: Post-Cutover (Apiary Manager)

On the next turn after cutover:

1. Read `~/.local/state/apiary/migration-outcome.json` (or `~/.local/state/pimote/migration-outcome.json` if rolled back) and report the result.
2. Run `node .pi/skills/rebrand-migrate/scripts/audit.mjs` and confirm zero leftover Pimote hubs, `refs/pimote/*`, or state-bound session dirs.
3. Verify workspaces, moved task worktrees (`git status`), past Manager/task sessions, Caddy Apps sync (**Settings → Apps**), and unauthenticated HTTP 200 on `/pwa/manifest.json`, `/pwa/icon-*.png`, `/pwa/badge-96.png`, and `/.well-known/assetlinks.json`.
4. Update external extensions (`~/.config/apiary/extensions/`, `my-pi`) from `@pimote/sdk*` / `pimote:*` to `@apiary/sdk*` / `apiary:*`, plus external MCP configs, `Makefile.local`, `Deployment.md`, and shell aliases, then restart `apiary.service`.
5. Complete external channel cutover: federated peers, Cloudflare Tunnel/Access/OAuth callbacks (`com.apiary.android:/oauth/callback` and `https://wear.googleapis.com/3p_auth/com.apiary.android`), Play Console `assetlinks.json` SHA-256 fingerprints, npm deprecation of `@pimote/*`, PWA reinstall if origin changed, and Apiary Android/Wear sign-in.
