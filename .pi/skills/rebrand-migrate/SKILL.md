---
name: rebrand-migrate
description: Manager runbook and scripts to migrate an existing host, workspaces, hubs, git refs, transcripts, Caddy Apps, and systemd service from pimote to a new brand name.
---

# Rebrand Migration

Migrate a live host from `pimote` to a new brand slug (`<to>`). Every script defaults to dry-run; inspect its output before passing `--apply`.

## Inputs

Confirm these values with the user before mutating anything:

- `--from` (default `pimote`) and `--to` (new lowercase slug, e.g. `apiary`)
- `--display-from` / `--display-to` if the display name differs from Title Case
- Whether to commit tracked hub metadata changes (`--commit` on `migrate-workspaces.mjs`)
- Whether Caddy durable Apps are enabled (`--clean-caddy` during cutover)
- Whether to rewrite all `<from>_*` tool names in historical transcripts (`--all-tools`) or only semantic display/link entries (default)
- Whether any active task sessions should be finished or archived before cutover

## Phase 1: Inventory

Run a read-only audit first:

```bash
node .pi/skills/rebrand-migrate/scripts/audit.mjs --to <to>
```

Review the output for:

- Existing destination XDG directories (`EXISTS!` means resolve conflicts before cutover)
- Non-archived task worktrees that will move and require `git worktree repair`
- Hubs with `.pimote-hub.json`, `<!-- pimote:members (managed block) -->`, or `.git/info/pimote-generated-baseline.json`
- Repositories carrying `refs/pimote/*` (archived task refs and session change history)
- Extensions in `~/.config/pimote/extensions`
- Federation peers (`federation.json` and `federation-id`)
- Active Caddy Apps server block (`pimote_apps`)

## Phase 2: Workspaces and Hubs (live server safe)

Dry-run workspace and git ref migration across all scan roots from `config.json` (or pass `--root <path>`):

```bash
node .pi/skills/rebrand-migrate/scripts/migrate-workspaces.mjs --to <to>
```

Apply when the dry-run matches expectations (add `--commit` to commit tracked hub manifest and `AGENTS.md` marker updates in hub repos):

```bash
node .pi/skills/rebrand-migrate/scripts/migrate-workspaces.mjs --to <to> --apply --commit
```

This renames `.<from>-hub.json` → `.<to>-hub.json`, updates `AGENTS.md` managed block markers without altering surrounding prose, migrates `.git/info/<from>-generated-baseline.json`, and moves `refs/<from>/*` → `refs/<to>/*` atomically via `git update-ref`.

## Phase 3: External Extensions and Local Configs

Inspect and update external files outside the main app repository while workspaces are still live:

- User extensions under `~/.config/<from>/extensions/` and sibling extension repos (such as `my-pi`): update `@<from>/sdk*` imports and `<from>:*` EventBus channels (`detect`, `panels`, `activity`, `subagents`, `navigate`, `downloads`, `voice`, `settings-changed`).
- External agent harness MCP configs, user skills, `AGENTS.md` references, and persistent agent directories that reference the `<from>` MCP server or `<from>_*` tool names.
- Local repo overrides (`Makefile.local`, `Deployment.md`) and shell aliases referencing `<from>` binaries, env vars, or Docker images (`<from>-android-builder:local`).

## Phase 4: Stopped-Server Cutover

Host state and Pi transcripts must migrate while the server is stopped so shutdown hooks do not overwrite migrated JSON files.

If running inside the live server being migrated, stopping `<from>.service` terminates this Manager session. Preview the cutover dry-run now, then hand the `--apply` command to the user to run in a local shell:

```bash
# Preview while running
bash .pi/skills/rebrand-migrate/scripts/cutover.sh --to <to> --clean-caddy

# Run from a local shell to perform the cutover
bash .pi/skills/rebrand-migrate/scripts/cutover.sh --to <to> --clean-caddy --apply
```

`cutover.sh` performs four steps in order:

1. Stops and disables `<from>.service`.
2. Runs `migrate-host-state.mjs --apply`:
   - Moves (or copies with `--mode copy`) `$XDG_CONFIG_HOME/<from>`, `$XDG_STATE_HOME/<from>`, and `$XDG_CACHE_HOME/<from>` to `<to>`, preserving `federation-id`.
   - Rewrites `config.json`, `themes.json`, `env`, `user-profiles.json`, `projects/registry.json`, `session-metadata.json`, `rotation.json`, `tasks/records/*.json`, `apps.json`, `app-gateways.json`, `static-host/*.json`, and `file-downloads/*.json`.
   - Runs `git worktree repair` for every non-archived task worktree moved under `<state>/tasks/worktrees/`.
   - With `--clean-caddy`, deletes the old `<from>_apps` HTTP server block from Caddy's loopback admin API to prevent a port collision on `caddyListen`.
3. Runs `migrate-transcripts.mjs --apply`:
   - Renames encoded session folders under `~/.pi/agent/sessions/` whose paths pointed into the old XDG directories.
   - Rewrites `.jsonl` files structurally via JSON parsing: header `cwd` and `parentSession`, semantic `customType` entries (`<from>-task-workspace`, `<from>:session-message`, `<from>:voice:interrupt`, `<from>:chat-post*`, `<from>:shared-chat`), `/<from>/attachments/` paths, and `<from>_ask_manager` (or all `<from>_*` tools with `--all-tools`).
4. Installs/reloads systemd and starts `<to>.service` once the new package and unit file are in place.

Deploy the new package and write `<to>.service` before or immediately after running `cutover.sh --apply`, then start `<to>.service`.

## Phase 5: Post-Cutover Verification

Run after `<to>.service` is up:

```bash
systemctl --user status <to>.service
node .pi/skills/rebrand-migrate/scripts/audit.mjs --to <to>
```

Check:

- `audit.mjs` reports zero hubs needing migration, zero `refs/<from>/*`, zero state-bound `<from>` session dirs, and all XDG dirs present at `<to>`.
- Workspaces, hubs, active task worktrees (`git status` inside each moved worktree), and past Manager/task sessions open normally.
- If Caddy Apps are enabled, **Settings → Apps** reports `synced` and app subdomains resolve.
- Public endpoints return HTTP 200 without auth redirect: `/pwa/manifest.json`, `/pwa/icon-192.png`, `/pwa/icon-512.png`, `/pwa/badge-96.png`, and `/.well-known/assetlinks.json`.

## Phase 6: External Release Channels and Hosting Checklist

Complete outside the host after the code rebrand lands:

- **GitHub & npm:** Rename repository if applicable; claim `@<to>` npm scope; configure npm Trusted Publishing (OIDC) for the renamed app and SDK publish workflows; deprecate `@<from>/<from>` and `@<from>/sdk`; push new release tags.
- **GCP & Google Play:** Update Workload Identity Pool / service account repository claims; create the new Play Console app listing (phone + Wear OS + Android Auto) if `applicationId` changed; update `client/static/.well-known/assetlinks.json` with the new Play App Signing SHA-256 fingerprints.
- **Cloudflare / Reverse Proxy:** Update Tunnel hostname/routes, Access bypass rules (`/pwa/*`, `/.well-known/assetlinks.json`), and Managed OAuth callback allowlists (`<applicationId>:/oauth/callback` and `https://wear.googleapis.com/3p_auth/<applicationId>`, plus `.debug`).
- **Federated peers:** Upgrade peer servers together or coordinate cutover so `federation-id`, peer URLs, and wire prefixes stay aligned.
- **Clients:** Reinstall the PWA on each browser/device if the origin hostname changed, and sign in to the new Android/Wear app.
