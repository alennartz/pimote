#!/usr/bin/env bash
set -euo pipefail
# Expose only read-only inputs. The rehearsal and all its children have a private
# network namespace, no home directory from the host and disposable storage.
state=${XDG_STATE_HOME:-$HOME/.local/state}/pimote
config=${XDG_CONFIG_HOME:-$HOME/.config}/pimote/config.json
sessions=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}/sessions
inputs=(--ro-bind "$config" /input/config.json --ro-bind "$sessions" /input/sessions)
for item in user-profiles.json session-metadata.json conversation-metadata.json federation-profiles.json apps.json static-host file-downloads session-change-history conversation-change-history; do
  if [[ -e "$state/$item" ]]; then
    inputs+=(--ro-bind "$state/$item" "/input/state/$item")
  fi
done
bwrap --unshare-all --die-with-parent --new-session --clearenv \
  --ro-bind /usr /usr --symlink usr/bin /bin --symlink usr/lib /lib --symlink usr/lib64 /lib64 \
  --ro-bind /etc/passwd /etc/passwd --ro-bind /etc/group /etc/group --ro-bind "$(command -v node)" /node \
  --proc /proc --dev /dev --tmpfs /tmp --setenv PATH /usr/bin --setenv HOME /tmp \
  --ro-bind "$PWD" /candidate --ro-bind "$1" /previous "${inputs[@]}" --chdir /tmp \
  /node /candidate/scripts/upgrade/check.mjs /previous --real
