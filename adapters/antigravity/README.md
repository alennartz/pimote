# Antigravity for Pimote

This Pimote extension registers Antigravity as a folder conversation harness. It starts `agy acp --process-per-session`. Pi remains the default harness.

## Install from this checkout

Use Node 26.14 or later and a Pimote build that supports external harnesses. Run these commands from the repository root:

```sh
npm ci
make install-antigravity
```

The installer uses a dedicated adapter directory under `${XDG_CONFIG_HOME:-$HOME/.config}/pimote` and leaves a custom `extensions/antigravity.mjs` in place. `make install-antigravity` does not restart Pimote. The current local deploy template includes the adapter install in `make deploy`.

## Configure

Install `agy` outside any working folder. Set `PIMOTE_ANTIGRAVITY_BIN` to the trusted executable's absolute path in the Pimote service environment. If the setting is absent, the extension does not register Antigravity.

Sign in to Antigravity as the account that runs Pimote. To opt in to Gemini API key authentication, set `PIMOTE_ANTIGRAVITY_AUTH=gemini-api-key` and supply `GEMINI_API_KEY` to that account's service environment. The adapter selects this method only when Antigravity requires authentication and advertises the method. Antigravity can remember the choice. Do not paste credentials into a prompt.

By default, the adapter passes `--dangerously-skip-permissions` to `agy`. Antigravity auto-approves tool requests. To let Antigravity request approval, set `PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS=0`, or pass `dangerouslySkipPermissions: false` to the factory below. Antigravity can still make direct workspace edits without asking.

Restart Pimote after configuration changes. Select **Antigravity** when you create a folder conversation. The harness runs with the service account's local permissions. ACP is not a sandbox.

To supply configuration in a trusted extension module instead of service environment variables, use the packaged factory:

```js
import { createAntigravityExtension } from '@pimote/antigravity';

export default createAntigravityExtension({ executable: '/opt/antigravity/bin/agy' });
```

## Test

From the repository root, run `npm --prefix adapters test` after the build prerequisites above. The fixtures use no network or model account.

For a live ACP continuity probe with a signed-in test account and available model quota, run:

```sh
npm --prefix adapters run smoke:antigravity -- /absolute/path/to/agy
```
