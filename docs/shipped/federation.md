# Connect trusted Pimote servers

Federation lets you browse workspaces, open sessions and use one rotation across several machines. Each session runs on its **origin server**. There is no replicated session or offline copy.

A connection works in both directions. **Which machine opens it does not grant access.** For example, a laptop behind NAT can connect out to a VPS, and a phone connected to the VPS can work on the laptop. The laptop needs no public address or inbound port.

Only pair machines and users you fully trust. Sharing includes running commands and reading and writing files. Relays can see traffic and are trusted to represent the original requester. Remote reports can serve interactive content under the front server’s web origin. Pairing authenticates adjacent servers, not end users. Protect the whole deployment with your network or reverse proxy, and use HTTPS or a private encrypted tunnel between machines.

## Pair a laptop with a VPS

1. Use matching Pimote builds. Create `federation.json` containing `{}` beside `config.json` on each machine (`$XDG_CONFIG_HOME/pimote`, normally `~/.config/pimote`). Restart each server. Open **Settings → Federation** on each and copy its local ID. It is also in `$XDG_STATE_HOME/pimote/federation-id` (normally `~/.local/state/pimote/federation-id`). Keep this ID across restarts and never copy it to another server.
2. Generate a separate random secret for each pair, for example with `openssl rand -hex 32`. Set the same value in `LAPTOP_VPS_TOKEN` in both server process environments. Never use an ID as a secret.
3. Replace the example IDs below with the actual IDs. Here the VPS is `11111111-1111-4111-8111-111111111111` and the laptop is `22222222-2222-4222-8222-222222222222`.

**Laptop** — open the connection to the VPS and offer only this laptop’s workspaces and sessions:

```json
{
  "peers": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
      "name": "VPS",
      "url": "https://vps.example.net",
      "token": "$LAPTOP_VPS_TOKEN",
      "share": "local"
    }
  ],
  "users": {
    "11111111-1111-4111-8111-111111111111": { "alex": "alex" }
  }
}
```

**VPS** — accept the laptop’s connection and import what it offers:

```json
{
  "peers": [
    {
      "id": "22222222-2222-4222-8222-222222222222",
      "name": "Laptop",
      "token": "$LAPTOP_VPS_TOKEN",
      "import": true
    }
  ]
}
```

Restart both servers. Connect to the VPS as `alex`. Sessions open as `alex` on the laptop should appear in the VPS rotation. Park one and check the laptop: it should be parked there too. The laptop does not see the VPS’s workspaces or sessions.

To share **both ways**, also set `"import": true` on the laptop’s VPS entry and `"share": "local"` on the VPS’s laptop entry. Leave `url` on the laptop only. To reverse which server opens the connection, move `url` and any proxy credentials to the other server, using the new destination’s address. Leave sharing and identity settings in place.

## Choose what can travel over each link

Each `peers` entry describes a direct neighbour. Its `id` and `token` are required. `name` is a local display label. With just an ID and token, neither machine gets access.

| Setting        | Effect on this server                                                                                                                         |
| -------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`          | Open and maintain a connection to this HTTP(S) origin, without a path. Omit to wait for the peer. Exactly one side needs a URL.               |
| `import`       | `true` includes the peer’s offered origins in this server’s effective context. Defaults to `false`.                                           |
| `share`        | `"none"` (default) offers nothing. `"local"` offers this server only. `"everything"` also offers imported origins that permit onward sharing. |
| `allowReshare` | Allow this peer to pass on what you offer. Defaults to `false`, even with `"share": "everything"`.                                            |
| `headers`      | Optional reverse-proxy credentials for the server opening the connection. They are not passed on to other peers.                              |

For a **chain** where Home should use Laptop through VPS:

- Laptop shares `local` with VPS and sets `allowReshare: true` on that entry.
- VPS imports from Laptop and shares `everything` with Home.
- Home imports from VPS. It sees both VPS and Laptop. If Laptop leaves `allowReshare` off, Home sees VPS only.

For another hop, VPS must also allow Home to reshare. Every relay checks the full path and its own sharing rules. Enabling `everything` includes future eligible origins too. There are no per-resource permissions.

## Users and sessions

The origin maps the **first server the user connected to** and the original username to a local profile. Intermediate servers do not rename the user. For the chain above, put Home’s ID in Laptop’s `users` map even though Laptop connects only to VPS. Use `{"default":"default"}` for the default profile on both machines. Unmapped names get separate stable identities derived from the requesting server’s ID and username. A mapping is not an access policy.

Open membership, participation, locks and parking live at the origin. The server you connect to keeps combined order and selection in `federation-profiles.json` and supplies rotation preferences. Remote paths and session IDs carry their origin UUID. `/.pimote/<uuid>/…` paths are client addresses, not local directories.

## Routes, outages and diagnosis

Open **Settings → Federation** and choose **Refresh** to inspect peer connections, sharing settings, rejected paths, active routes, alternatives and offline origins. The same snapshot is available via `GET /_federation/status` when enabled. It excludes tokens, proxy headers and user mappings.

- Rings, mutual sharing and redundant links are supported. Pimote discards individual paths that loop or repeat a server. A path can contain up to 128 servers. An origin contributes once, even if multiple peers offer it.
- Shortest eligible paths win, with server IDs breaking ties. If the active path disappears, Pimote switches to an available alternative and resynchronizes live session observers. Once on a fallback it keeps that path when an equally short link returns, to avoid interrupting work again.
- Without a route, the origin’s rows leave the live view until it returns. **Commands in flight are never replayed.** If the connection dropped after you sent a command, check the session before retrying. A browser stream or download may need to be reopened.
- If a peer is offline, check the IDs, tokens and which side has a URL. Check that the proxy allows WebSocket upgrades on `/_federation/control/v3`. The dialer retries after two seconds by default (`retryMs` at the top level). An online peer with no visible origins may need `import` here or `share` there.

All federation traffic, including session interaction, browser video and input, images, reports and downloads, runs over the peer connection. Do not expose a separate tunnel endpoint. Use relative asset links in reports. Apps, voice, global settings and provider logins stay local. Hubs, task checkouts and parking dependencies cannot span servers.

## Proxy credentials

For example, add this to the entry containing `url` if the destination uses a Cloudflare Access service token with a **Service Auth** policy:

```json
{
  "headers": {
    "CF-Access-Client-Id": "$VPS_ACCESS_ID",
    "CF-Access-Client-Secret": "$VPS_ACCESS_SECRET"
  }
}
```

`token` and header values may be literals or whole environment references such as `$NAME`, with no shell expansion. Include the scheme in an `Authorization` value. Missing or empty variables, invalid or reserved headers, tokens shorter than 32 characters, repeated tokens or duplicate peer IDs prevent startup.

## Upgrade from `upstreams`

The old control protocol and `upstreams` configuration are incompatible. Stop and upgrade all peers together. Keep their `federation-id` files. For each old link, configure both ends with the other server’s ID and a fresh shared token. The former aggregator can keep its `url` and `headers` and set `import: true`. The former upstream must explicitly offer `share: "local"` or `"everything"`. Enable onward sharing only where intended. Replace `pollMs` with `retryMs` if needed.

Move username mappings to each origin, keyed by the original requesting server. For multi-hop links, map the original username directly to the intended final profile. Unmapped multi-hop profiles from the old hop-by-hop scheme may have different names; add explicit mappings to retain access to those profiles. Verify each route and profile before resuming work.

Restart after changing the file or environment. Remove `federation.json` and restart to disable federation without deleting sessions.
