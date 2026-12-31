# static-host-pwa-smoke

Verifies that static-host cards under **Conversation actions → Outputs** render as links, that desktop links target a new tab, and that mobile links open the report in the same tab with Back returning to the conversation. The service worker must pass `/s/<slug>/` requests through rather than returning the client shell.

## Location

`tools/manual-test/static-host-pwa-smoke/static-host-pwa-smoke.mjs`

## Invocation

```bash
npm run build
node tools/manual-test/static-host-pwa-smoke/static-host-pwa-smoke.mjs
```

## Inputs

None. The script builds its own sandbox under `os.tmpdir()`. It removes
the sandbox after a passing run and preserves it on failure.

## Outputs

- Per-test ✓/✗ lines on stdout.
- Pimote stdout and stderr captured to a log file in the sandbox. The
  script prints its path.
- Failing `agent-browser` commands print their errors.
- Non-zero exit status if any assertion fails.

## Prerequisites

- Workspaces built (`npm run build`).
- `agent-browser` on `PATH`.
- A working `HOME` writable temp dir.
