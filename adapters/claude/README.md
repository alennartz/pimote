# Claude Agent for Pimote

**Claude Agent** (`claude`) is an optional [external harness](../../packages/sdk/docs/external-harnesses.md) for the Pimote web client. It uses Anthropic’s [TypeScript Agent SDK](https://code.claude.com/docs/en/agent-sdk/overview) directly, not ACP or Pi’s Anthropic provider. Pi stays the default.

Live use requires an **Anthropic Console API key**, API billing and access to the chosen model. A Claude subscription is neither required nor supported for authentication. The adapter does not use a CLI login, Pi’s `/login`, an OAuth token or an ambient `ANTHROPIC_API_KEY`. [Tests](#test-without-a-model-account) need no account.

## Install or update from source

Use a Linux host with Node.js 26.14.0+, npm 11.21.3+, Make and a Pimote build from this checkout. Linux x64 is the tested target. The adapter relies on Unix file ownership and permissions; native Windows is unsupported. Other host platforms are unverified.

Run from the repository root as the user that runs Pimote, with the same `XDG_CONFIG_HOME`:

```sh
npm ci
make install-claude
```

This installs the adapter and its dependencies under `${XDG_CONFIG_HOME:-$HOME/.config}/pimote/adapters/claude` and creates `pimote/extensions/claude.mjs` under the same config root. It replaces the adapter directory, preserves a custom extension entry and does not restart Pimote. Keep credentials and state out of the install directory.

The pinned SDK (0.3.353) supplies its native CLI (2.1.353) through an **optional npm dependency**. Don’t omit optional packages. Install on the target host so the binary matches its architecture and libc, and make sure the service can execute it. No separate global CLI or sign-in is needed. For live use the service needs network access to Anthropic. See [CLI requirements](https://code.claude.com/docs/en/setup) and [SDK startup troubleshooting](https://code.claude.com/docs/en/agent-sdk/troubleshooting).

## Configure the service

1. Have a secret manager or administrator provision a private file containing only the [Console API key](https://platform.claude.com/settings/keys), not an environment assignment. Use a regular file (no symlinks or additional hard links) of at most 4 KiB, owned by the service user or root, readable by the service, mode `0600` or `0400`. Keep it in a private directory outside every workspace. Never paste the key into chat, a command line, a repository or Pimote Settings.
2. Set **only the path** in the Pimote service environment. For example:

   ```ini
   PIMOTE_CLAUDE_API_KEY_FILE=/var/lib/pimote/secrets/anthropic-api-key
   ```

3. Restart Pimote. In a trusted workspace, choose **New session** → **Claude Agent**. Without the variable the adapter does not register. A picker entry confirms registration, not API access: the adapter reads the file when opening a session.

Optional service variables:

- `PIMOTE_CLAUDE_MODEL`: initial model ID or alias. Unset uses the SDK default. **Model** and **Thinking** (effort) are available between turns only when the CLI reports a supported selection.
- `PIMOTE_CLAUDE_MAX_BUDGET_USD`: positive number passed to the SDK as `maxBudgetUsd`. This is a [query budget](https://code.claude.com/docs/en/agent-sdk/cost-tracking), not a hard billing cap or a shared limit across sessions and reopens.
- `PIMOTE_CLAUDE_ALLOW_BASH`: `0` or unset disables Bash. Read the [Bash requirements](#bash-is-opt-in) before setting `1`.

The adapter creates a private home under `${XDG_STATE_HOME:-$HOME/.local/state}/pimote/claude` (service-owned, mode `0700`). Keep it separate from workspaces: neither directory may contain the other. Preserve this directory, including `.claude` and `.pimote-sessions`, and the workspace’s canonical path. The CLI’s default local transcript cleanup period is 30 days. Pimote’s separately saved display history cannot replace a missing SDK conversation. Reopening a started session must resume the same external conversation ID or fail.

## Trust and permissions

Use a dedicated, least-privileged service account and restrict access to Pimote. **All Claude Agent sessions use the same service account and API billing.** Any attached observer can answer a question or approve an action. Use only trusted workspaces and participants. A private SDK home and filtered environment do not isolate processes running as the same OS user. Prompts, images, file contents and tool results can reach Anthropic. Protect both the SDK state and Pimote’s transcripts.

- The adapter disables hooks, leaves user and project settings sources off, and supplies only Pimote’s session-scoped HTTP MCP configuration. At open, it appends the workspace’s top-level `AGENTS.md` if it is a regular text file of at most 32 KiB (no symlinks or additional hard links).
- The [SDK’s file permissions](https://code.claude.com/docs/en/agent-sdk/permissions) restrict file tools to the workspace. **Read**, **Glob** and **Grep** can run without approval. **Edit** and **Write** request a fresh decision for each change. The dialog describes the operation, path and size of new content, not a full patch. Review applied changes in the transcript or Git.
- `pimote_docs` can run without approval. File offers, report publishing and Apps operations request approval. These tools run in Pimote, outside the CLI’s file-tool controls. Check the content and destination before approving. Apps changes can affect other users. Dismissing a permission request does not grant access.

### Bash is opt-in

With `PIMOTE_CLAUDE_ALLOW_BASH=1`, each proposed command needs **Allow once**. Inspect the whole command and any scripts it invokes: shell execution can change files without separate edit prompts. The adapter rejects requests for background execution or a sandbox bypass. It does not enable permission bypass or automatic approval of sandboxed commands.

Use only on a host that supports the [CLI’s Bash sandbox](https://code.claude.com/docs/en/sandbox-setup). On Linux this requires Bash, `bubblewrap` (`bwrap`), `socat` and permission to create the required namespaces. The adapter requires the sandbox to start when Bash is enabled. A missing dependency such as `socat` can prevent the entire session from opening. If the sandbox is unavailable, leave Bash off; don’t bypass it. SDK permissions are not isolation for untrusted code.

See [Using Claude Agent in Pimote](../../docs/shipped/claude.md) for session controls and limits.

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

Only with authorization to incur API charges, after building the adapter, set `PIMOTE_CLAUDE_API_KEY_FILE` to the absolute key file path in the test shell and run:

```sh
npm --prefix adapters/claude run smoke -- --confirm-paid
```

This sends **two billable prompts** in a temporary workspace and private home. It asks for a random marker, closes the session, reopens the same ID and checks exact recall without resending the marker. It uses `PIMOTE_CLAUDE_MODEL` or `haiku`, passes a $0.25 budget to each SDK query, denies permission requests and removes the temporary workspace and state on exit. It does not test Pimote’s web client or the installed service.
