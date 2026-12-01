# Durable Apps

Durable **Apps** expose long-lived web applications on dedicated subdomains (for example `https://<slug>.apps.example.com`). Unlike session-scoped static hosts (`/s/<slug>/`), an App outlives the session that registered it. Registered Apps appear on the Home screen as icon tiles, and the Settings dialog has an **Apps** pane for adding, editing, and removing them. When no Apps are registered, the Home screen shows no Apps section at all.

## Architecture

Pimote stays unaware of DNS, TLS, and external authentication. The deployment configures two static routes on its external reverse proxy:

- Pimote's public origin routes to Pimote.
- A wildcard app domain (for example `*.apps.example.com`) routes to an external Caddy sidecar.

Pimote persists the App catalog in `$XDG_STATE_HOME/pimote/apps.json` (default `~/.local/state/pimote/apps.json`) and reconciles one dedicated HTTP server block in Caddy through Caddy's loopback admin API. Caddy forwards HTTP, streaming, and WebSocket traffic directly to each App's target origin.

## Configuration

Add an `apps` block to `$XDG_CONFIG_HOME/pimote/config.json`:

```json
{
  "roots": ["/srv/repos"],
  "apps": {
    "publicUrlTemplate": "https://{slug}.apps.example.com",
    "caddyAdminUrl": "http://127.0.0.1:2019",
    "caddyListen": "127.0.0.1:8080",
    "caddyServerName": "pimote_apps"
  }
}
```

| Field               | Required | Default          | Rules                                                                                                    |
| ------------------- | -------- | ---------------- | -------------------------------------------------------------------------------------------------------- |
| `publicUrlTemplate` | Yes      | none             | `http://` or `https://` origin with no path, query, or hash. Contains `{slug}` once inside the hostname. |
| `caddyAdminUrl`     | Yes      | none             | Loopback `http://` origin (`localhost`, `127.0.0.1`, or `[::1]`) without credentials or path.            |
| `caddyListen`       | No       | `127.0.0.1:8080` | Listen address for the Pimote-managed Caddy HTTP server.                                                 |
| `caddyServerName`   | No       | `pimote_apps`    | Caddy server key under `/config/apps/http/servers/<name>`.                                               |

When `apps` is omitted, Pimote hides the Home screen Apps section, and new sessions do not load the Apps tools. See [Settings and configuration](settings.md#when-a-change-applies) for when changes apply.

## Target rules

Each App targets an HTTP or HTTPS origin reachable from the Pimote host:

- Scheme must be `http://` or `https://`.
- Embedded credentials, query strings, fragments, and paths other than `/` are rejected.
- Pimote's port, Caddy's admin port, and the `caddyListen` port are blocked on loopback hosts and wildcard addresses.
- Link-local and cloud metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`) are blocked.

The port restriction does not cover other LAN addresses. Validation checks the hostname in the supplied URL, not the address returned by DNS.

Pimote does not supervise app processes. Start and maintain the upstream process outside Pimote (for example with systemd, Docker, or a remote host).

## Icons

Each App can carry an optional icon: an `http://` or `https://` image URL, or a `data:image` URI, up to 2048 characters. For HTTP(S) URLs, Pimote rejects credentials and applies the hostname and port checks in [Target rules](#target-rules). Validation checks only the supplied URL, not DNS results or redirect destinations.

For a configured HTTP(S) icon, the browser requests `/app-icons/<slug>`. Pimote follows redirects and accepts a successful response with an `image/*` content type and a nonempty body of at most 1 MiB. It rejects a declared `Content-Length` above that limit, but checks actual body size only after buffering. This is not a streaming size cap. Pimote caches accepted bytes in memory and serves them with an ETag for revalidation. Failures are negatively cached for five minutes.

Use only trusted icon sources and redirects. Pimote serves proxied `image/svg+xml` without sanitizing it. When opened as a document, an SVG can run scripts with access to Pimote's same-origin data.

The browser loads a configured data URI directly. If the icon is missing or fails, the browser tries `<app url>/favicon.ico` directly, then a letter tile with the title's first character.

## Pi tools

Each new session started while the Apps gateway is configured loads three tools:

- `pimote_app_register`: registers a durable App by `slug` (1 to 63 lowercase letters, digits, and single hyphens), `title`, `target`, optional `description`, optional `icon` (image URL or `data:image` URI), and optional `overwrite` (default `false`). Returns `{app, sync}`.
- `pimote_app_list`: returns all registered Apps sorted by title then slug plus `{sync}`.
- `pimote_app_remove`: removes a registered App by `slug`, reconciles Caddy, and returns `{removed, sync}`.

## Sync and reload behavior

Pimote does not poll upstream targets for health. It reports only Caddy route sync state (`synced` or `error`).

- Enabling or changing `apps` initializes or reconfigures the gateway and attempts Caddy reconciliation at once.
- Removing `apps` disables the gateway but does not remove existing routes from Caddy. If the routes must stop serving, remove them from Caddy separately.
- If Caddy is unreachable at boot or during a change, Pimote keeps the App catalog on disk, sets `sync.status` to `error`, and continues running. Click **Resync** in Settings → Apps (or trigger another change) after Caddy recovers.
- Reconciling Caddy updates the HTTP server config and triggers a Caddy reload. Active WebSocket connections on Apps close after Caddy's configured grace period, so apps that use WebSockets need normal reconnect logic.
- Unmatched hostnames reaching Caddy's Pimote server receive HTTP `404` (`Unknown Pimote app`).
