# Durable Apps

Durable **Apps** expose long-lived web applications on dedicated subdomains (for example `https://<slug>.apps.example.com`). Unlike conversation-scoped static hosts (`/s/<slug>/`), an App outlives the conversation that registered it. Open **Apps** on Home to see the registered tiles, or search by title or slug in **Workspaces** or in **Mod+K**. Apps open in new tabs. On mobile, use **Settings → Apps** to add, edit, and remove them. The Apps button appears only when there are registered Apps.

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

When `apps` is omitted, Pimote hides the Apps button, and new conversations do not load the Apps tools. See [Settings and configuration](settings.md#when-a-change-applies) for when changes apply.

## Target rules

Each App targets an HTTP or HTTPS origin reachable from the Pimote host:

- Scheme must be `http://` or `https://`.
- Embedded credentials, query strings, fragments, and paths other than `/` are rejected.
- Pimote's port, Caddy's admin port, and the `caddyListen` port are blocked on loopback hosts and wildcard addresses.
- Link-local and cloud metadata addresses (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::254`, `metadata.google.internal`, `metadata.goog`) are blocked.

The port restriction does not cover other LAN addresses. Validation checks the hostname in the supplied URL, not the address returned by DNS.

Pimote does not supervise app processes. Start and maintain the upstream process outside Pimote (for example with systemd, Docker, or a remote host).

## Icons

Each App can carry an optional icon: an `http://` or `https://` image URL, or a `data:image` URI, up to 2048 characters. For HTTP(S) URLs, Pimote rejects credentials and checks each URL, redirect, and resolved address against the blocked hosts and local ports in [Target rules](#target-rules). Those ports are also blocked on this host's LAN addresses. Other LAN icon sources remain allowed. The HTTP client resolves the hostname again when it connects, so a hostile DNS server can change the address after validation.

For a configured HTTP(S) icon, the browser requests `/app-icons/<slug>`. Pimote follows a bounded redirect chain and accepts a successful response with a valid `image/*` media type and a nonempty body of at most 1 MiB. It normalizes the media type and does not forward its parameters. It rejects a declared `Content-Length` above that limit, but checks actual body size only after buffering. This is not a streaming size cap. Pimote caches accepted bytes in memory and serves them with an ETag for revalidation. Failures are negatively cached for five minutes.

Use only trusted icon sources and redirects. Pimote does not sanitize proxied SVG or other XML-based images, but blocks scripts when they are opened as documents.

The browser loads a configured data URI directly. If the icon is missing or fails, the browser tries `<app url>/favicon.ico` directly, then a letter tile with the title's first character.

## Pi tools

With the Apps gateway configured, new coding conversations get three tools:

- `pimote_app_register`: registers a durable App by `slug` (1 to 63 lowercase letters, digits, and single hyphens), `title`, `target`, optional `description`, optional `icon` (image URL or `data:image` URI), and optional `overwrite` (default `false`). Returns `{app, sync}`.
- `pimote_app_list`: returns all registered Apps sorted by title then slug plus `{sync}`.
- `pimote_app_remove`: removes a registered App by `slug`, reconciles Caddy, and returns `{removed, sync}`.

## Sync and reload behavior

Pimote does not poll upstream targets for health. It reports only Caddy route sync state (`synced` or `error`).

- Removing `apps` closes its Caddy routes without deleting the catalog or stopping upstream processes. Re-enabling it restores the routes. The external proxy can return an error while the listener is closed.
- If Caddy is unavailable, Pimote logs a warning and retries, including after restart. Existing routes can remain reachable until cleanup succeeds. Changing Caddy servers waits for the old server to close. While Apps are disabled, Home also shows a warning.
- Pimote stores Caddy identities in `$XDG_STATE_HOME/pimote/app-gateways.json`. Keep it with the App catalog. If this file is unavailable, or predates an already removed configuration, cleanup after restart is not guaranteed.
- Pimote syncs the identity file and syncs its directory where supported. On Windows and filesystems without directory sync, power loss can lose the latest rename. A process restart alone preserves it.
- Caddy must support `ETag` and `If-Match`. Pimote keeps a closed server's inert configuration to fence delayed writes. Do not remove it. Older Pimote versions and other clients that omit `If-Match` can bypass the fence.
- If the catalog cannot be read, Pimote retries without applying routes or accepting catalog changes. On mobile, **Resync** in **Settings → Apps** also retries while Apps are enabled.
- Caddy reloads can close active WebSockets after its grace period. Unmatched hostnames on an active App server receive HTTP `404` (`Unknown Pimote app`).
