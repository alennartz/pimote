# Claude Agent for Pimote

**Claude Agent** (`claude`) is an optional [external harness](../../packages/sdk/docs/external-harnesses.md) for the Pimote web client. It uses Anthropic’s [TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) directly, not ACP or Pi’s Anthropic provider. Pi stays the default.

By default, the bundled Claude Code CLI uses the **Pimote service account’s existing authentication and configuration**. No Pimote key file or login is required. Set `PIMOTE_CLAUDE_API_KEY_FILE` only if you want an isolated CLI home and separately billed Console API access. [Tests](#test-without-a-model-account) need no account.

## Install or update from source

Use a Linux host with Node.js 26.14.0+, npm 11.21.3+, Make and a Pimote build from this checkout. Linux x64 is the tested target. The adapter relies on Unix file ownership and permissions; native Windows is unsupported. Other host platforms are unverified.

Run from the repository root as the user that runs Pimote, with the same `XDG_CONFIG_HOME`:

```sh
npm ci
make install-claude
```

This installs the adapter and its dependencies under `${XDG_CONFIG_HOME:-$HOME/.config}/pimote/adapters/claude` and creates `pimote/extensions/claude.mjs` under the same config root. It replaces the adapter directory, preserves a custom extension entry and does not restart Pimote. Keep credentials and state out of the install directory.

The pinned SDK (0.3.358) supplies its native CLI through an **optional npm dependency**. Don’t omit optional packages. Install on the target host so the binary matches its architecture and libc, and make sure the service can execute it. A global CLI isn’t used to run sessions. Live use requires network access, a valid credential, model access and available quota. See [CLI requirements](https://code.claude.com/docs/en/setup) and [SDK startup troubleshooting](https://code.claude.com/docs/en/agent-sdk/troubleshooting).

## Configure the service

### Ambient Claude Code setup (default)

1. Leave `PIMOTE_CLAUDE_API_KEY_FILE` **unset**. Run Pimote as the same OS user whose Claude Code setup you want to use. Match `HOME`, `CLAUDE_CONFIG_DIR` (default `$HOME/.claude`) and `PATH` in the service environment. A system service may not inherit your shell’s environment or have access to the same credential store.
2. Check [Claude Code authentication](https://code.claude.com/docs/en/authentication) outside Pimote, as that user. If the CLI is installed, `claude auth status --text` can help diagnose a missing or expired login. Use Anthropic’s own flow for sign-in or renewal. Pimote doesn’t import login tokens, manage a Claude login or use Pi’s `/login`. Never paste credentials into chat, Pimote Settings or a repository.
3. Review the [trust requirements](#trust-and-permissions), restart Pimote and choose **New conversation** → **Claude Agent** in a trusted workspace. The picker confirms registration, not access. If a turn fails, check the service account’s configuration and model access, not the browser user’s login.

The CLI inherits selected OS and Claude Code variables, not the full service environment. Helpers that depend on shell-specific variables may need configuration in the account’s Claude Code user settings. An existing `ANTHROPIC_API_KEY` can take precedence over a saved sign-in in a noninteractive session. Check [authentication precedence](https://code.claude.com/docs/en/authentication#authentication-precedence) if usage isn’t billed as expected.

**Which credentials should I use?** [Anthropic’s credential rules](https://code.claude.com/docs/en/legal-and-compliance#authentication-and-credential-use) allow an individual to sign in to the unmodified Claude Code binary with their own subscription. They don’t allow a third-party app to offer Claude.ai login, collect session tokens or route other people’s requests through a personal subscription. For Agent SDK products and services, Anthropic recommends Console API keys or a supported cloud provider. Review the [Agent SDK terms](https://code.claude.com/docs/en/agent-sdk/overview#license-and-terms) and [hosting conditions](https://code.claude.com/docs/en/legal-and-compliance#can-customers-offer-claude-code-in-their-products) before deploying for others.

### Isolated Console API key (optional)

1. Have a secret manager or administrator provision a private file containing only the [Console API key](https://platform.claude.com/settings/keys), not a login token or environment assignment. Use a regular file (no symlinks or additional hard links) of at most 4 KiB, owned by the service user or root, readable by the service, mode `0600` or `0400`. Keep it in a private directory outside every workspace.
2. Set **only the absolute path** in the Pimote service environment. For example:

   ```ini
   PIMOTE_CLAUDE_API_KEY_FILE=/var/lib/pimote/secrets/anthropic-api-key
   ```

3. Restart Pimote. The adapter reads the file when opening a conversation. An invalid file fails rather than falling back to the account’s Claude Code login. Unset the variable and restart to return to the default.

### Service options and state

- `PIMOTE_CLAUDE_MODEL`: initial model ID or alias. Unset uses the SDK default. **Model** and **Thinking** (effort) are available between turns only when the CLI reports a supported selection.
- `PIMOTE_CLAUDE_MAX_BUDGET_USD`: positive number passed to the SDK as `maxBudgetUsd`. This is a [query budget](https://code.claude.com/docs/en/agent-sdk/cost-tracking), not a hard billing cap or a shared limit across sessions and reopens.

Pimote records conversation reservations under `${XDG_STATE_HOME:-$HOME/.local/state}/pimote/claude` (service-owned, mode `0700`). Keep it separate from workspaces: neither directory may contain the other. The CLI keeps conversations in its normal config directory by default, or in `.claude` under this private state directory in isolated mode. Preserve both the reservations and CLI transcripts, the service account and the workspace’s canonical path. Switching modes doesn’t migrate conversations. The CLI normally cleans up local transcripts after 30 days. Pimote’s display history cannot replace a missing SDK conversation: reopening a started session must resume the same external conversation ID or fail.

## Access and configuration

All sessions run in `bypassPermissions` mode without tool approval prompts, using the service account’s local permissions. Isolation belongs to the host environment.

- **Default:** the SDK loads [Claude Code configuration](https://code.claude.com/docs/en/agent-sdk/claude-code-features) from user, project and local sources, including `CLAUDE.md`, rules, skills, enabled plugins, hooks and configured MCP servers.
- **Isolated key-file mode:** the adapter uses a private `HOME` / `CLAUDE_CONFIG_DIR` with the configured Console API key, skips user, project and local settings, and supplies only Pimote’s conversation-scoped HTTP MCP configuration.
- In either mode the adapter appends the workspace’s top-level `AGENTS.md` if it is a regular text file of at most 32 KiB (no symlinks or additional hard links).

See [Using Claude Agent in Pimote](../../docs/shipped/claude.md) for conversation controls and limits.

## Test without a model account

From the repository root, without installing a user extension or setting a key:

```sh
npm ci
make build-sdk
npm ci --prefix adapters/claude --ignore-scripts
npm test --prefix adapters/claude
```

The tests use fixtures and dummy credentials. The Linux loopback tests run the bundled SDK and CLI against local test servers inside a network namespace. They skip when `bwrap` is missing or the host denies namespace creation, rather than calling a live provider. Check the skip count before assuming CLI coverage.

## Optional paid continuity check

This check uses isolated mode only. With authorization to incur API charges, build the adapter, set `PIMOTE_CLAUDE_API_KEY_FILE` to the absolute key file path in the test shell and run:

```sh
npm --prefix adapters/claude run smoke -- --confirm-paid
```

This sends **two billable prompts** in a temporary workspace and private home. It asks for a random marker, closes the session, reopens the same ID and checks exact recall without resending the marker. It uses `PIMOTE_CLAUDE_MODEL` or `haiku`, passes a $0.25 budget to each SDK query, and removes the temporary workspace and state on exit. It does not test Pimote’s web client or the installed service.
