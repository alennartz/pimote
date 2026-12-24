# Updating Pimote

For a new installation, use the [desktop installer or standalone server archive](https://github.com/alennartz/pimote/releases/latest). Both include Bun. **Existing npm servers can keep using npm.** Migration is optional. Never switch distributions, change a service or restart active work without approval.

## Identify the installation

Manager runs on the server, not necessarily on the computer displaying the conversation. Update only the requested installation. Check Manager memory for the user's preferences. Use the running installation details in Manager's context, or run `pimote installation info --json` using the actual launcher. This command identifies the files invoked; a different `pimote` on PATH might not be running the service. Older versions may only have `pimote version`.

Identify who launches the process, its working directory, service account, startup arguments and state paths. Keep environment files private. Do not print tokens or a full service environment. For a source checkout, container, versioned deployment or custom wrapper, use its own deployment instructions. If ownership is unclear, ask rather than replacing a global package.

## Update an installed desktop app

Finish active work, quit Pimote, then run the new Windows setup (.exe), macOS installer (.pkg) or Debian package (.deb) for the same architecture. On Ubuntu, use the package installer or `sudo apt install ./pimote-linux-x64.deb`. The installer replaces the app, not your settings or sessions. Reopen Pimote from the applications menu. The portable update and rollback commands do not apply to an installed app.

## Update a portable installation

Run the stable top-level launcher in the extracted directory (`./pimote` on Unix, `pimote.cmd` on Windows), not a binary inside the app. Use the same user and state directory as the running application.

```sh
./pimote update --check
./pimote update
./pimote update --status
```

The default channel is stable. Use `--channel next` only for an opted-in prerelease installation. Official builds check a signed release manifest and the archive hash. If verification fails, stop. Local builds without a pinned release key cannot fetch updates.

An update stages a separate release. `./pimote rollback` cancels a pending change before activation. **Staged does not mean running.** Wait for active work and pending dialogs to finish, including Manager's reply. Quit Pimote and reopen it, or restart the standalone service using its normal supervisor. If both desktop and server use this installation, stop both before relaunching. Don't restart the server from the Manager turn that depends on it. Arrange a handoff to the user or an independent service operator. Confirm the running version and verify the original URL, workspaces and session history. On failure, run `./pimote rollback` and restart to select the previous release. Rollback changes the executable, not your data.

## Keep npm

For a standard global npm install, use the same account and npm prefix as before. Check the candidate’s Node and npm requirements first. For Node 22 installations with npm 10, upgrade npm to 11.21.3 before upgrading Pimote. npm 10 can fail with `ENOTEMPTY` when replacing bundled dependencies.

```sh
npm view @pimote/pimote@latest engines
npm install -g @pimote/pimote@latest
pimote version
```

The npm command remains server-only. No system Bun is needed for Node installations. Keep the existing service command and restart through its usual owner after work is idle. Verify startup in the service logs; `systemctl restart` is normally silent. If necessary reinstall the exact previous npm version and restart. Don't run a global install to update a project-local dependency.

## Migrate an npm server to the portable release

1. Offer this alternative during installation maintenance, not during unrelated work. If declined, remember that preference and continue with npm.
2. Record the current version and startup command. Back up the service definition, config and state using the owner's normal backup process. Preserve `HOME`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `PI_CODING_AGENT_DIR`, port, bind address, environment files and proxy configuration. Keep Node and Pi if extensions depend on them.
3. Download `release.json`, `release.json.sig` and the matching `pimote-<platform>-<architecture>.tar.gz` from the same official release. **Authenticate the archive before extracting it** as described below. Use a dedicated, writable directory owned by the service user, separate from the old install. Keep the entire directory together, including hidden files. Verify `./pimote version` and `./pimote installation info --json` without starting another server. If no matching archive or trusted key is available, stay on npm.
4. With approval and work idle, stop the old server first. Older releases don't hold the current state lock. Never run old and new servers together on the same state. Change only the service executable and launch mode, e.g. `node /old/bin/pimote.js start --loopback` becomes `/opt/pimote/pimote --server --loopback`. Preserve any additional flags. For systemd, reload the unit after changing it. Don't run `pimote init` or move the user's data.
5. Start through the normal supervisor. Confirm the original endpoint, Manager memory, representative workspaces, sessions and provider access. Keep the old install until this succeeds. If it fails, stop the replacement, restore the original service definition and start the old server.

### Verify the initial download

Use a release verification key obtained independently from a trusted maintainer. Do not trust a key, script or checksum solely because it came with the download. With the public key saved as `verification.pem` and OpenSSL 3:

```sh
openssl pkeyutl -verify -pubin -inkey verification.pem -rawin -in release.json -sigfile release.json.sig
```

Stop if verification fails. Confirm the signed manifest's version and channel match the intended release. In `assets`, find the unique entry for the host (`linux-x64`, `macos-arm64` or `win-x64`). Compare its exact name, byte count and SHA-256 with the archive on disk using `wc -c` and `shasum -a 256` or PowerShell's `Get-Item` and `Get-FileHash`. Do not extract or run anything on a mismatch.
