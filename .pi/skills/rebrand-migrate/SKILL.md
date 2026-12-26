---
name: rebrand-migrate
description: Manager runbook and scripts to migrate an existing host, workspaces, hubs, git refs, transcripts, Caddy Apps, and systemd service from Pimote to Apiary.
---

# Pimote to Apiary Migration

Migrate a live host from Pimote (`pimote`) to Apiary (`apiary`). Every script defaults to dry-run; inspect output before passing `--apply`.

## Execution Order

| Stage | Server state | Who runs it | What happens |
| --- | --- | --- | --- |
| **1. Pre-Upgrade** | `pimote.service` running | Manager | Audit host, preview dry-runs, finish/archive open tasks, install Apiary binary & unit file (stopped), add non-breaking external prep |
| **2. Cutover** | Stopped (no server running) | Local shell (`cutover.sh`) | Stop `pimote.service`, migrate hubs/refs, move XDG dirs & rewrite JSON/env, repair worktrees, clean Caddy `pimote_apps`, migrate transcripts, start `apiary.service` |
| **3. Post-Upgrade** | `apiary.service` running | Manager | Verify host health, migrate external extensions & sibling repos, complete external cleanup & client cutover |

Do not run `migrate-workspaces.mjs --apply`, `migrate-host-state.mjs --apply`, or `migrate-transcripts.mjs --apply` while `pimote.service` is running: active sessions can write new `refs/pimote/*` or overwrite JSON state on shutdown, and Pimote stops recognizing renamed `.apiary-hub.json` hubs.

## Stage 1: Pre-Upgrade (Pimote running)

Confirm choices with the user:

- Whether to commit tracked hub metadata changes (`--commit-hubs`)
- Whether Caddy durable Apps are enabled (`--clean-caddy`)
- Whether to rewrite all `pimote_*` tool names in historical transcripts (`--all-tools`) or only `pimote_ask_manager` (default)
- Whether any active task sessions should be finished or archived before cutover

Run the read-only inventory and full cutover dry-run:

```bash
node .pi/skills/rebrand-migrate/scripts/audit.mjs
bash .pi/skills/rebrand-migrate/scripts/cutover.sh --clean-caddy --commit-hubs
```

Review the output for:

- Destination XDG directories marked `EXISTS!` (resolve conflicts before cutover)
- Non-archived task worktrees under `~/.local/state/pimote/tasks/worktrees/`
- Hubs carrying `.pimote-hub.json`, `<!-- pimote:members (managed block) -->`, or `.git/info/pimote-generated-baseline.json`
- Repositories carrying `refs/pimote/*`
- Extensions under `~/.config/pimote/extensions`
- Federation peers (`federation.json` and `federation-id`)
- Active Caddy Apps server block (`pimote_apps`)

Before stopping Pimote, complete safe additive prep that does not disturb the running service:

- Build and install the Apiary package and write `~/.config/systemd/user/apiary.service` (do not start it yet).
- Add Apiary Managed OAuth callback URLs (`com.apiary.android:/oauth/callback`, `https://wear.googleapis.com/3p_auth/com.apiary.android`, plus `.debug`) alongside the existing Pimote entries in Cloudflare Access.
- Create the `@apiary` npm scope, npm Trusted Publishing bindings, GCP WIF/service account updates, and Play Console listing (`com.apiary.android`) if releasing externally.

## Stage 2: Cutover (server stopped)

Stopping `pimote.service` terminates any Manager session running inside Pimote. Hand this exact command to the user to run in a local shell (drop `--clean-caddy` if Apps are unused; add `--all-tools` if desired):

```bash
bash .pi/skills/rebrand-migrate/scripts/cutover.sh --clean-caddy --commit-hubs --apply
```

`cutover.sh` executes in order while no server is running:

1. Stops and disables `pimote.service`.
2. Runs `migrate-workspaces.mjs --apply`: renames `.pimote-hub.json` → `.apiary-hub.json` (using `git mv` when tracked), updates `AGENTS.md` managed block markers without changing surrounding prose, migrates `.git/info/pimote-generated-baseline.json` → `.git/info/apiary-generated-baseline.json`, moves `refs/pimote/*` → `refs/apiary/*` via `git update-ref`, and commits tracked hub changes when `--commit-hubs` is set.
3. Runs `migrate-host-state.mjs --apply`: moves (or copies with `--mode copy`) `$XDG_CONFIG_HOME/pimote`, `$XDG_STATE_HOME/pimote`, and `$XDG_CACHE_HOME/pimote` to `apiary` (preserving `federation-id`), rewrites `config.json`, `themes.json`, `env`, `user-profiles.json`, `projects/registry.json`, `session-metadata.json`, `rotation.json`, `tasks/records/*.json`, `apps.json`, `app-gateways.json`, `static-host/*.json`, and `file-downloads/*.json`, runs `git worktree repair` for every moved non-archived task worktree, and deletes `pimote_apps` from Caddy's loopback admin API when `--clean-caddy` is set.
4. Runs `migrate-transcripts.mjs --apply`: renames encoded session dirs under `~/.pi/agent/sessions/` pointing into Pimote XDG dirs and rewrites `.jsonl` entries via JSON parsing (header `cwd` and `parentSession`, semantic `customType`s, `/pimote/attachments/` paths, and `pimote_ask_manager` or all `pimote_*` tools with `--all-tools`).
5. Reloads user systemd and enables/starts `apiary.service` if `~/.config/systemd/user/apiary.service` exists.

## Stage 3: Post-Upgrade (Apiary running)

Once `apiary.service` is running, run Manager verification:

```bash
systemctl --user status apiary.service
node .pi/skills/rebrand-migrate/scripts/audit.mjs
```

Verify:

- `audit.mjs` reports zero hubs needing migration, zero `refs/pimote/*`, zero state-bound `pimote` session dirs, and all XDG dirs present at `apiary`.
- Workspaces, hubs, moved task worktrees (`git status` inside each), and past Manager/task sessions open normally.
- If Caddy Apps are enabled, **Settings → Apps** reports `synced` and app subdomains resolve.
- Public endpoints return HTTP 200 without auth redirect: `/pwa/manifest.json`, `/pwa/icon-192.png`, `/pwa/icon-512.png`, `/pwa/badge-96.png`, and `/.well-known/assetlinks.json`.

Update external extensions and host-local references (restart `apiary.service` after changing extensions):

- User extensions under `~/.config/apiary/extensions/` and sibling extension repos (such as `my-pi`): update `@pimote/sdk*` → `@apiary/sdk*` imports and `pimote:*` → `apiary:*` EventBus channels (`detect`, `panels`, `activity`, `subagents`, `navigate`, `downloads`, `voice`, `settings-changed`).
- External agent harness MCP configs, user skills, `AGENTS.md` references, and persistent agent directories referencing the `pimote` MCP server or `pimote_*` tool names.
- Local repo overrides (`Makefile.local`, `Deployment.md`) and shell aliases referencing `pimote` binaries, `PIMOTE_*` env vars, or `pimote-android-builder:local`.

Complete external cleanup after Apiary is verified:

- Upgrade federated peer servers so `federation-id`, peer URLs, and `/.apiary/...` wire prefixes align.
- Switch Cloudflare Tunnel/DNS routes and remove old Pimote OAuth callbacks once clients have moved.
- Update `client/static/.well-known/assetlinks.json` with the Apiary Play App Signing SHA-256 fingerprints, deprecate `@pimote/pimote` and `@pimote/sdk` on npm, reinstall PWAs if the origin hostname changed, and sign in to the Apiary Android/Wear app.
