# Connect trusted Pimote servers

Federation is an opt-in prototype for machines you control. Connect the usual client to one server and use its Home, search and rotation across the connected machines. A session runs at its origin, including shell commands, file operations and the agent's tools. No replicated session is created.

**Only use this with fully trusted machines and users.** A link grants access to the entire reachable context, including the ability to run commands. Trust extends in both directions: remote servers can deliver interactive content under the front server's web origin. Tokens authenticate peer requests, not the people using Pimote. Usernames on ordinary connections are still self-declared. Protect the entire deployment, including every ordinary HTTP and WebSocket endpoint. Use HTTPS or a private encrypted tunnel between machines. Do not expose Pimote directly on a public network.

## Connect Home to Desktop

1. Run matching Pimote builds. Generate a separate random secret for this directed link, for example with `openssl rand -hex 32`. Keep config files private (`chmod 600`), outside source control and hosted reports. Replace `REPLACE_WITH_SECRET` in both examples with that same secret.
2. On Desktop, create a JSON file such as `~/.config/pimote/federation.json`:

   ```json
   {
     "incoming": [{ "token": "REPLACE_WITH_SECRET", "users": { "alex": "alex" } }]
   }
   ```

3. On Home, create its own file, replacing the URL with Desktop's origin (no path, query or credentials):

   ```json
   {
     "upstreams": [{ "url": "https://desktop.example.net", "token": "REPLACE_WITH_SECRET" }]
   }
   ```

4. On both machines set `PIMOTE_FEDERATION` to the absolute path of the local file in the **server process environment** and restart. For a foreground launch:

   ```sh
   PIMOTE_FEDERATION="$HOME/.config/pimote/federation.json" pimote start
   ```

   A reverse proxy must pass the `Authorization`, `X-Pimote-Origin` and `X-Pimote-Via` headers and allow WebSocket upgrades on `/_federation/control/v2`, `/_federation/ws` and `/ws/browser`. Keep the browser's `Origin` and `Sec-WebSocket-Protocol` headers intact. The front server needs network access to its direct upstreams; the phone does not.

5. Connect as `alex` on Home. A session opened as `alex` on Desktop should enter Home's rotation. Park it on Home and check Desktop: it should be parked there too. Desktop does not see Home's local sessions.

Remove the environment variable and restart to disable federation. This does not delete any sessions. Configuration changes, including token rotation, require restarting the affected servers.

## Identity and routes

- `incoming[].users` maps an incoming username to a local username **at that hop**. Use `{"default":"default"}` if you use the default profile on both machines. Unmapped names receive separate identities derived from the link token and username. Rotating a token changes these default identities. Mapping is not an allowlist.
- Each server creates `federation-id` under its Pimote state directory on first use. Preserve that UUID on restart; do not copy it to another machine. Remote workspace paths and session IDs carry the origin UUID, so identical checkout paths don't collide. The synthetic `/.pimote/<uuid>/…` paths are client addresses, not local directories.
- Open membership, participation, locks and parking live at the origin. The server you connect to holds the combined order and selection in `federation-profiles.json` and supplies rotation preferences. A projected user can share an origin profile without sharing the whole view.
- To add a hop, configure both `incoming` and `upstreams` on the intermediate server. Each configured upstream has a persistent control connection, even when no browser is connected. Peers send their tree and ancestry at connection time and push changes. Back edges are rejected. In a diamond, established routes take precedence; the first discovery round breaks ties in config order.
- When a branch disconnects its rows leave the live view, and requests to its origins fail. The other branches stay available. Lost routes are reserved in memory rather than automatically switching to a path that might map to a different user. Failed connections retry after two seconds by default (`retryMs`; the old `pollMs` setting is accepted as a fallback). Rows return on reconnect. Failed commands are not replayed: if the connection dropped after sending a command, check the session before retrying. Restarting the aggregator rebuilds route selection; keep mappings consistent across alternative paths.

## Connections

Home, search, rotation and live profile updates share the existing control connections. Opening another tab does not require a new connection to every server.

The first direct command to a remote server, such as opening a session or reading a file, opens a dedicated WebSocket for that tab along the selected route. The tab reuses it until the tab or route disconnects. Intermediate servers authenticate each hop and relay the session traffic. Shared browser video and input use a separate connection; downloads and reports stream over HTTP. All connections are initiated toward the configured upstream: a reverse tunnel into an unreachable machine is not provided.

## Prototype limits

Browser sharing, file downloads, image uploads and session-hosted reports use the same route as the owning session. Use relative asset links in reports. Apps, voice, global settings and provider logins are not aggregated. Hubs, task checkouts and parking dependencies cannot span servers. There is no offline copy, automatic failover, or per-resource access control.
