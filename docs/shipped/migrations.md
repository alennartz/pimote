# Installation migrations

Ask the local [Manager](workspaces.md#open-manager): “Check what needs migrating for the staged Pimote release. Show me the plan before restarting.” Use Manager’s own chat, not a guest mention. Everyone connected to this installation will briefly lose their connection when the service restarts.

Install the new package **without starting it**. Keep the old server running until the handoff. With the source checkout’s local installation targets, use `make install-local`, not `make deploy`. Don’t run another deployment or switch the `current` link during the migration. For the first upgrade from a release without this guide, ask Manager to read `docs/shipped/migrations.md` in the staged package.

Run the staged package’s `pimote-migrate` command as the service account. If the command isn’t on `PATH`, use `node "$package/migrations/cli.mjs"` with the service’s Node executable. For a local package installation, `package` is `${PIMOTE_INSTALL_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/pimote}/current/node_modules/@pimote/pimote`. Keep the service’s `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME` and `PIMOTE_SERVICE_NAME` (default `pimote`).

1. Run `pimote-migrate --check`. Report the installation, pending changes, conflicts and unavailable repositories. This command makes no changes. Don’t paste config contents, transcripts or secrets into chat.
2. Before scheduling, confirm the operator approves downtime and has access to a terminal for recovery. Let active work finish. Stop other writers. If nothing is pending, don’t request a restart.
3. On a supported Linux user service, run `pimote-migrate --schedule` once. Tell the user to reconnect and ask for status. **Scheduled does not mean completed.** A separate systemd unit waits ten seconds, verifies the service and staged release, stops Pimote, migrates and starts the service on success. Don’t stop the service from inside its own chat.
4. After reconnecting, run `pimote-migrate --status` and `pimote-migrate --check`. Check that the correct release is running. Retry deferred Git references when the original repositories are available. Their history logs are already converted.

For a custom service or a manual installation, stop all writers from a separate terminal. Run `pimote-migrate --apply --offline`, then `pimote-migrate --check`. Start the new server only after success. Applying requires `flock`. The automatic handoff requires a systemd user unit that starts `node /path/to/bin/pimote.js start` directly.

If the worker fails after stopping Pimote, leave the service stopped. From a terminal, run `pimote-migrate --status`, resolve the reported problem and repeat the offline commands. The tool backs up originals under `$XDG_STATE_HOME/pimote/migrations/` (normally `~/.local/state/pimote/migrations/`). Keep all run directories, including interrupted ones, and the previous release until verified. Restoring an old binary alone does not restore its data format.

The conversation migration preserves IDs, profiles, queue dependencies, archive flags, App ownership, completion criteria and recorded Git changes. It leaves Pi transcripts untouched. Old `/sessions/` links and unsent browser drafts don’t carry over. Migrate federated installations separately and keep peers on matching builds.

On first startup with shared parking, Pimote upgrades `user-profiles.json` and `rotation.json` in the state directory. Back up both before starting if you may need to roll back. If people parked the same conversation differently, a scheduled follow-up takes precedence, then the first valid park in username order. The resulting park applies to everyone. Queue membership and locks remain personal.
