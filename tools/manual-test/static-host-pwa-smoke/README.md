# static-host-pwa-smoke

Verifies client-side behavior for static-host bundles:

- `Panel.svelte` renders a card with `href` as a clickable `<a>`.
- `/s/<slug>/` requests pass through the service worker to the network
  unmodified.
- Browser-back from a hosted bundle returns to the session view.

The script:

1. Builds a sandboxed `HOME` with isolated pi state and pimote config.
2. Fabricates a pi session JSONL for the sandbox project folder.
3. Writes `<storeDir>/<sessionId>.json` with one static-host entry
   pointing at a bundle inside the project folder.
4. Starts pimote on a free port.
5. Uses `agent-browser` to open the PWA and the seeded session. The
   extension's `session_start` handler replays the entry and emits a
   panel card with `href: /s/<slug>/`.
6. Asserts:
   - An `<a href="/s/static-host-pwa-smoke-bundle/">` element renders
     in the panel.
   - Clicking it lands on `/s/static-host-pwa-smoke-bundle/` and the
     bundle's `index.html` body is visible (proves SW pass-through —
     no SPA shell).
   - `history.back()` returns to the session view.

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
