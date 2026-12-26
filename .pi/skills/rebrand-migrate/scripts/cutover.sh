#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

MODE="move"
APPLY=0
CLEAN_CADDY=0
ALL_TOOLS=0
COMMIT_HUBS=0
SKIP_WORKSPACES=0
SKIP_SYSTEMD=0

usage() {
  cat <<'EOF'
Usage: cutover.sh [options]

Execute the stopped-server cutover from pimote to apiary:
  1. Stop and disable pimote.service (user systemd)
  2. Run migrate-workspaces.mjs (hub manifests, AGENTS.md markers, baselines, refs/pimote/*)
  3. Run migrate-host-state.mjs (XDG dirs, JSON state, env, worktree repair, optional Caddy cleanup)
  4. Run migrate-transcripts.mjs (Pi session dirs and JSONL transcripts)
  5. Enable and start apiary.service if its unit file exists

Dry-run by default; pass --apply to execute.

Options:
  --mode <move|copy>      Move or copy XDG directories (default: move)
  --clean-caddy           Remove pimote_apps Caddy server block via loopback admin API
  --commit-hubs           Commit tracked hub manifest/AGENTS.md changes in hub repos
  --all-tools             Rewrite every pimote_* tool name in transcripts
  --skip-workspaces       Skip migrate-workspaces.mjs (if already run or deferred)
  --skip-systemd          Skip systemctl stop/disable/start steps
  --apply                 Apply changes (default: dry-run)
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --clean-caddy) CLEAN_CADDY=1; shift ;;
    --commit-hubs) COMMIT_HUBS=1; shift ;;
    --all-tools) ALL_TOOLS=1; shift ;;
    --skip-workspaces) SKIP_WORKSPACES=1; shift ;;
    --skip-systemd) SKIP_SYSTEMD=1; shift ;;
    --apply) APPLY=1; shift ;;
    --dry-run) APPLY=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

WORKSPACE_ARGS=()
[[ "$COMMIT_HUBS" -eq 1 ]] && WORKSPACE_ARGS+=(--commit)

HOST_ARGS=(--mode "$MODE")
[[ "$CLEAN_CADDY" -eq 1 ]] && HOST_ARGS+=(--clean-caddy)

TRANSCRIPT_ARGS=()
[[ "$ALL_TOOLS" -eq 1 ]] && TRANSCRIPT_ARGS+=(--all-tools)

if [[ "$APPLY" -eq 1 ]]; then
  WORKSPACE_ARGS+=(--apply)
  HOST_ARGS+=(--apply)
  TRANSCRIPT_ARGS+=(--apply)
fi

has_systemd=0
if [[ "$SKIP_SYSTEMD" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
  has_systemd=1
fi

if [[ "$has_systemd" -eq 1 ]]; then
  if [[ "$APPLY" -eq 1 ]]; then
    if systemctl --user is-active --quiet pimote.service 2>/dev/null; then
      echo "[cutover] Stopping pimote.service"
      systemctl --user stop pimote.service
    fi
    if systemctl --user is-enabled --quiet pimote.service 2>/dev/null; then
      echo "[cutover] Disabling pimote.service"
      systemctl --user disable pimote.service
    fi
  else
    echo "[DRY RUN] Would stop and disable pimote.service (if active/enabled)"
  fi
fi

if [[ "$SKIP_WORKSPACES" -eq 0 ]]; then
  node "$SCRIPT_DIR/migrate-workspaces.mjs" "${WORKSPACE_ARGS[@]}"
fi
node "$SCRIPT_DIR/migrate-host-state.mjs" "${HOST_ARGS[@]}"
node "$SCRIPT_DIR/migrate-transcripts.mjs" "${TRANSCRIPT_ARGS[@]}"

if [[ "$has_systemd" -eq 1 ]]; then
  XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
  NEW_UNIT="$XDG_CONFIG/systemd/user/apiary.service"
  if [[ "$APPLY" -eq 1 ]]; then
    systemctl --user daemon-reload
    if [[ -f "$NEW_UNIT" ]]; then
      echo "[cutover] Enabling and starting apiary.service"
      systemctl --user enable --now apiary.service
    else
      echo "[cutover] ${NEW_UNIT} not found yet. Install the apiary package and systemd unit, then run:"
      echo "  systemctl --user daemon-reload && systemctl --user enable --now apiary.service"
    fi
  else
    echo "[DRY RUN] Would reload user systemd and enable/start apiary.service if ${NEW_UNIT} exists"
  fi
fi
