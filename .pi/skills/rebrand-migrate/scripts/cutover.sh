#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

FROM="pimote"
TO=""
DISPLAY_FROM=""
DISPLAY_TO=""
MODE="move"
APPLY=0
CLEAN_CADDY=0
ALL_TOOLS=0
SKIP_SYSTEMD=0

usage() {
  cat <<'EOF'
Usage: cutover.sh --to <new-name> [options]

Execute the stopped-server rebrand cutover:
  1. Stop and disable <from>.service (user systemd)
  2. Run migrate-host-state.mjs (XDG dirs, JSON state, env, worktree repair, optional Caddy cleanup)
  3. Run migrate-transcripts.mjs (Pi session dirs and JSONL transcripts)
  4. Enable and start <to>.service if its unit file exists

Dry-run by default; pass --apply to execute.

Options:
  --from <name>           Old lowercase brand slug (default: pimote)
  --to <name>             New lowercase brand slug (required)
  --display-from <label>  Old display name for appName match
  --display-to <label>    New display name for appName rewrite
  --mode <move|copy>      Move or copy XDG directories (default: move)
  --clean-caddy           Remove old <from>_apps Caddy server block via loopback admin API
  --all-tools             Rewrite every <from>_* tool name in transcripts
  --skip-systemd          Skip systemctl stop/disable/start steps
  --apply                 Apply changes (default: dry-run)
  -h, --help              Show this help
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --from) FROM="$2"; shift 2 ;;
    --to) TO="$2"; shift 2 ;;
    --display-from) DISPLAY_FROM="$2"; shift 2 ;;
    --display-to) DISPLAY_TO="$2"; shift 2 ;;
    --mode) MODE="$2"; shift 2 ;;
    --clean-caddy) CLEAN_CADDY=1; shift ;;
    --all-tools) ALL_TOOLS=1; shift ;;
    --skip-systemd) SKIP_SYSTEMD=1; shift ;;
    --apply) APPLY=1; shift ;;
    --dry-run) APPLY=0; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$TO" ]]; then
  echo "Error: --to <new-name> is required." >&2
  usage >&2
  exit 2
fi

COMMON_ARGS=(--from "$FROM" --to "$TO")
[[ -n "$DISPLAY_FROM" ]] && COMMON_ARGS+=(--display-from "$DISPLAY_FROM")
[[ -n "$DISPLAY_TO" ]] && COMMON_ARGS+=(--display-to "$DISPLAY_TO")

HOST_ARGS=("${COMMON_ARGS[@]}" --mode "$MODE")
[[ "$CLEAN_CADDY" -eq 1 ]] && HOST_ARGS+=(--clean-caddy)

TRANSCRIPT_ARGS=("${COMMON_ARGS[@]}")
[[ "$ALL_TOOLS" -eq 1 ]] && TRANSCRIPT_ARGS+=(--all-tools)

if [[ "$APPLY" -eq 1 ]]; then
  HOST_ARGS+=(--apply)
  TRANSCRIPT_ARGS+=(--apply)
fi

has_systemd=0
if [[ "$SKIP_SYSTEMD" -eq 0 ]] && command -v systemctl >/dev/null 2>&1; then
  has_systemd=1
fi

if [[ "$has_systemd" -eq 1 ]]; then
  if [[ "$APPLY" -eq 1 ]]; then
    if systemctl --user is-active --quiet "${FROM}.service" 2>/dev/null; then
      echo "[cutover] Stopping ${FROM}.service"
      systemctl --user stop "${FROM}.service"
    fi
    if systemctl --user is-enabled --quiet "${FROM}.service" 2>/dev/null; then
      echo "[cutover] Disabling ${FROM}.service"
      systemctl --user disable "${FROM}.service"
    fi
  else
    echo "[DRY RUN] Would stop and disable ${FROM}.service (if active/enabled)"
  fi
fi

node "$SCRIPT_DIR/migrate-host-state.mjs" "${HOST_ARGS[@]}"
node "$SCRIPT_DIR/migrate-transcripts.mjs" "${TRANSCRIPT_ARGS[@]}"

if [[ "$has_systemd" -eq 1 ]]; then
  XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME/.config}"
  NEW_UNIT="$XDG_CONFIG/systemd/user/${TO}.service"
  if [[ "$APPLY" -eq 1 ]]; then
    systemctl --user daemon-reload
    if [[ -f "$NEW_UNIT" ]]; then
      echo "[cutover] Enabling and starting ${TO}.service"
      systemctl --user enable --now "${TO}.service"
    else
      echo "[cutover] ${NEW_UNIT} not found yet. Install the ${TO} package and systemd unit, then run:"
      echo "  systemctl --user daemon-reload && systemctl --user enable --now ${TO}.service"
    fi
  else
    echo "[DRY RUN] Would reload user systemd and enable/start ${TO}.service if ${NEW_UNIT} exists"
  fi
fi
