# Connect trusted Pimote servers

Federation is an opt-in prototype for machines you control. Connect the usual client to one server and use its Home, search and rotation across the connected machines. A session runs at its origin, including shell commands, file operations and the agent's tools. No replicated session is created.

**Authentication belongs to your network or reverse proxy.** Pimote does not authenticate users or peers. Protect the entire deployment, including the federation endpoints, and use HTTPS or a private encrypted tunnel between machines. Only connect fully trusted machines and users: a peer can run commands across the reachable context, and remote reports can deliver interactive content under the front server's web origin.

## Connect Home to Desktop

Use matching Pimote builds. On each machine, create `federation.json` beside `config.json` in `$XDG_CONFIG_HOME/pimote` (default: `~/.config/pimote`). The presence of this file enables federation at startup.

1. On Desktop, if it only receives connections, use an empty JSON object:

   ```json
   {}
   ```

2. On Home, list Desktop's HTTP(S) origin without a path. This example maps Home's `alex` to Desktop's existing `alex` profile:

   ```json
   {
     "upstreams": [
       {
         "url": "https://desktop.example.net",
         "users": { "alex": "alex" }
       }
     ]
   }
   ```

3. Configure any proxy credentials as described below and restart both servers. Connect to Home as `alex`. A session opened as `alex` on Desktop should enter Home's rotation. Park it on Home and check Desktop: it should be parked there too. Desktop does not see Home's local sessions.

Changes to the file or environment require a restart. Remove the file and restart to disable federation without deleting sessions.

## Proxy headers

Each upstream can supply its own headers for HTTP requests and WebSocket handshakes. For example, if Desktop is behind [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/), authorize a service token with a **Service Auth** policy. Set its values in Home's server process environment and use this configuration on Home:

```json
{
  "upstreams": [
    {
      "url": "https://desktop.example.net",
      "users": { "alex": "alex" },
      "headers": {
        "CF-Access-Client-Id": "$DESKTOP_ACCESS_ID",
        "CF-Access-Client-Secret": "$DESKTOP_ACCESS_SECRET"
      }
    }
  ]
}
```

A header value may be a literal or a whole environment reference such as `$NAME`. There is no shell expansion or substitution inside strings. For `"Authorization": "$DESKTOP_AUTHORIZATION"`, include any scheme such as `Bearer ` in the environment value. A missing or empty variable, invalid header or attempt to override routing or transport headers stops startup. Each hop uses only its own configured credentials.

Allow WebSocket upgrades on `/_federation/control/v2`, `/_federation/ws` and `/ws/browser`. Preserve `X-Pimote-Origin`, `X-Pimote-Via`, the browser's `Origin` and `Sec-WebSocket-Protocol`. The front server needs network access to its direct upstreams; the phone does not.

## Identity and routes

- Optional `upstreams[].users` maps a local username to the name sent to that upstream. Use `{"default":"default"}` if you use the default profile on both machines. Unmapped names receive separate identities derived from the sending server's UUID and username. Mapping applies independently at each hop and is not an access policy.
- Each server creates `federation-id` under its Pimote state directory on first use. Preserve that UUID on restart; do not copy it to another machine. Remote workspace paths and session IDs carry the origin UUID, so identical checkout paths don't collide. The synthetic `/.pimote/<uuid>/…` paths are client addresses, not local directories.
- Open membership, participation, locks and parking live at the origin. The server you connect to holds the combined order and selection in `federation-profiles.json` and supplies rotation preferences. A projected user can share an origin profile without sharing the whole view.
- To add a hop, list the next server in the intermediate server's `upstreams`. Each configured upstream has a persistent control connection, even when no browser is connected. Peers send their tree and ancestry at connection time and push changes. Back edges are rejected. In a diamond, established routes take precedence; the first discovery round breaks ties in config order.
- When a branch disconnects its rows leave the live view, and requests to its origins fail. The other branches stay available. Lost routes are reserved in memory rather than automatically switching to a path that might map to a different user. Failed connections retry after two seconds by default (`retryMs`; the old `pollMs` setting is accepted as a fallback). Rows return on reconnect. Failed commands are not replayed: if the connection dropped after sending a command, check the session before retrying. Restarting the aggregator rebuilds route selection; keep mappings consistent across alternative paths.

## Connections

Home, search, rotation and live profile updates share the existing control connections. Opening another tab does not require a new connection to every server.

The first direct command to a remote server, such as opening a session or reading a file, opens a dedicated WebSocket for that tab along the selected route. The tab reuses it until the tab or route disconnects. Intermediate servers relay the session traffic. Shared browser video and input use a separate connection; downloads and reports stream over HTTP. All connections are initiated toward the configured upstream: a reverse tunnel into an unreachable machine is not provided.

## Prototype limits

Browser sharing, file downloads, image uploads and session-hosted reports use the same route as the owning session. Use relative asset links in reports. Apps, voice, global settings and provider logins are not aggregated. Hubs, task checkouts and parking dependencies cannot span servers. There is no offline copy, automatic failover, or per-resource access control.
