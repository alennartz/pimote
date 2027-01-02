# Connect trusted Pimote servers

Federation lets you browse workspaces, open conversations and use one work queue across several machines. Each conversation runs on its **origin server**. There is no replicated conversation or offline copy.

A connection works in both directions. **Which machine opens it does not grant access.** For example, a laptop behind NAT can connect out to a VPS, and a phone connected to the VPS can work on the laptop. The laptop needs no public address or inbound port.

Only pair machines and users you fully trust. Sharing includes running commands and reading and writing files. Relays can see traffic and are trusted to represent the original requester. Remote reports can serve interactive content under the front server’s web origin. Pairing authenticates adjacent servers, not end users. Protect the whole deployment with your network or reverse proxy, and use HTTPS or a private encrypted tunnel between machines.

## Pair a laptop with a VPS

1. Use matching Pimote builds. Upgrade both ends together; the current federation control protocol is v4. Create `federation.json` containing `{}` beside `config.json` on each machine (`$XDG_CONFIG_HOME/pimote`, normally `~/.config/pimote`). Restart each server. Open **Settings → Federation** on each and copy its local ID. It is also in `$XDG_STATE_HOME/pimote/federation-id` (normally `~/.local/state/pimote/federation-id`). Keep this ID across restarts and never copy it to another server.
2. Generate a separate random secret for each pair, for example with `openssl rand -hex 32`. Set the same value in `LAPTOP_VPS_TOKEN` in both server process environments. Never use an ID as a secret.
3. Replace the example IDs below with the actual IDs. Here the VPS is `11111111-1111-4111-8111-111111111111` and the laptop is `22222222-2222-4222-8222-222222222222`.

**Laptop** — open the connection to the VPS and offer only this laptop’s workspaces and conversations:

```json
{
  "peers": [
    {
      "id": "11111111-1111-4111-8111-111111111111",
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
      "token": "$LAPTOP_VPS_TOKEN",
      "import": true
    }
  ]
}
```

Restart both servers. Connect to the VPS as `alex`. Conversations open as `alex` on the laptop should appear in the VPS work queue. Park one and check the laptop: it should be parked there too. The laptop does not see the VPS’s workspaces or conversations.

To share **both ways**, also set `"import": true` on the laptop’s VPS entry and `"share": "local"` on the VPS’s laptop entry. Leave `url` on the laptop only. To reverse which server opens the connection, move `url` and any proxy credentials to the other server, using the new destination’s address. Leave sharing and identity settings in place.

## Server names and local aliases

Set `appName` in each server’s [config.json](settings.md) to give it a name such as `Laptop` or `VPS`. The default is `Pimote`. An origin shares that name with its workspaces, and relays pass it on unchanged. Changing `appName` updates the advertised name without restarting. The UUID remains the address for routing and delegation.

To call a server something else here, add its UUID to the top-level `aliases` map in **this server’s** `federation.json` and restart. For example, add this alongside `peers`:

```json
{
  "aliases": {
    "22222222-2222-4222-8222-222222222222": "Work Laptop"
  }
}
```

An alias works over any route, even if you never pair directly with that origin. It doesn’t grant access or travel to other servers. Existing `peers[].name` values still work as local aliases; `aliases` wins if both are set.

Settings, the launcher and `pimote_list_managers` use the same labels. If names clash, each gets a short UUID suffix, for example `Studio · a81c02` and `Studio · f37b19`. The suffix grows if needed. A peer without a known name or alias appears by UUID.

## Choose what can travel over each link

Each `peers` entry describes a direct neighbour. Its `id` and `token` are required. With just an ID and token, neither machine can browse or open the other’s work. Both can **send messages to known conversation IDs** by default. Add `"allowMessages": false` to refuse incoming agent messages from a peer.

| Setting         | Effect on this server                                                                                                                         |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `url`           | Open and maintain a connection to this HTTP(S) origin, without a path. Omit to wait for the peer. Exactly one side needs a URL.               |
| `import`        | `true` includes the peer’s offered origins in this server’s effective context. Defaults to `false`.                                           |
| `share`         | `"none"` (default) offers nothing. `"local"` offers this server only. `"everything"` also offers imported origins that permit onward sharing. |
| `allowReshare`  | Allow this peer to pass on what you offer. Defaults to `false`, even with `"share": "everything"`.                                            |
| `shareManager`  | Include Manager conversations and delegation in what you share. Requires `share` set to `"local"` or `"everything"`. Defaults to `false`.     |
| `allowMessages` | Accept messages to known root conversations, including closed Manager conversations. Defaults to `true`, even without sharing.                |
| `headers`       | Optional reverse-proxy credentials for the server opening the connection. They are not passed on to other peers.                              |

For a **chain** where Home should use Laptop through VPS:

- Laptop shares `local` with VPS and sets `allowReshare: true` on that entry.
- VPS imports from Laptop and shares `everything` with Home.
- Home imports from VPS. It sees both VPS and Laptop. If Laptop leaves `allowReshare` off, Home sees VPS only.

For another hop, VPS must also allow Home to reshare. Every relay checks the full path and its own sharing rules. Enabling `everything` includes future eligible origins too. You cannot select individual projects or conversations.

## Share Manager access

**Ask Manager** always starts on the server you’re connected to. To also make the laptop Manager available from the VPS, add `"shareManager": true` beside `"share": "local"` on the laptop’s VPS entry above. Restart the laptop server. The VPS does not have to share its own Manager.

- Search for **Manager** in the launcher on the VPS to open the laptop Manager’s shared direct chat.
- Ask the VPS Manager to delegate a request to the laptop. Only Manager conversations can list remote Managers and target one with `pimote_ask_manager`. The request goes to the laptop Manager’s shared conversation, with its own tools, instructions and memory.
- For Home to reach the laptop Manager through the VPS in the chain above, turn on `shareManager` on both the Laptop → VPS and VPS → Home offers. Each link must permit Manager access along the active route. If a fallback route doesn't, ordinary work remains available but Manager access goes away.

Without Manager sharing, Pimote omits that Manager from remote search, work queue and conversation access. This is not a sandbox: paired deployments with workspace access are trusted to run commands, read files and operate agents on the machine.

## Send messages without sharing conversations

A root agent can use `pimote_send_message` with a known conversation ID without being able to list, read or open the target. A message **starts a turn or steers an active agent**. If the harness doesn’t support steering, the message waits for the next turn. This applies to existing Manager conversations too, even when `shareManager` is off. If you don't want this, set `allowMessages` to `false` on the receiving server for that peer. This does not disable direct interaction with conversations you've explicitly shared.

For example, a laptop Manager can reply to a VPS Manager while the VPS shares no workspaces. Disabling incoming messages on the VPS blocks the reply, not the original delegation. For a relayed reply, the destination must allow onward sharing (`allowReshare`), the relay must offer `everything` to the sender, and each hop must allow messages. An origin may allow onward messaging even with `share: "none"`. If the recipient was closed or reaped, its origin resumes the saved conversation in the background. Messages never unarchive a conversation.

## Users and conversations

The origin maps the **first server the user connected to** and the original username to a local profile. Intermediate servers do not rename the user. For the chain above, put Home’s ID in Laptop’s `users` map even though Laptop connects only to VPS. Use `{"user":"user"}` for the default profile on both machines. Unmapped names get separate stable identities derived from the requesting server’s ID and username. A mapping is not an access policy.

Your [profile icon](settings.md) follows you to each origin that shares conversations with your server, including through relays. An icon saved directly on the origin takes precedence. Resetting that local icon reveals your shared icon. If several profiles map to the same user, the origin keeps the most recently received custom icon as its fallback. Only the profile that supplied it can clear it. Relays don’t replace the icon with their own or share a received icon as their own.

Remote chats show the user and Agent icons from that conversation’s origin. Identical names on different servers don’t share icons unless you map those users. Teams and the invitation picker stay local.

Manager follows your combined work queue from the server you’re connected to, using the same user mappings and Manager visibility as the web app. Peers must support queue sharing but don’t need Speechmux. Manager can switch focus without navigating your browser, read recent messages, answer a pending question or start work in a queued project on its own server. Sending an agent message requires messaging permission along the queue route.

Open membership, participation and locks are personal. Parking affects everyone with the item in their queue. Both are stored at the origin. The shared backlog and items pulled from it stay on their own server. The server you connect to keeps combined order and selection in `federation-profiles.json` and supplies work queue preferences. The public conversation ID is `<origin-server-uuid>~<local-conversation-id>`, even on the origin itself and with federation disabled. Use the full ID unchanged between machines, including in links to `/conversations/<conversationId>`. Preserve `federation-id` when moving the installation. Remote paths carry their origin UUID. `/.pimote/<uuid>/…` paths are client addresses, not local directories.

## Routes, outages and diagnosis

Open **Settings → Federation** and choose **Refresh** to inspect peer connections, sharing settings, rejected paths, active routes, alternatives and offline origins. The same snapshot is available via `GET /_federation/status` when enabled. It excludes tokens, proxy headers and user mappings.

- Rings, mutual sharing and redundant links are supported. Pimote discards individual paths that loop or repeat a server. A path can contain up to 128 servers. An origin contributes once, even if multiple peers offer it.
- Shortest eligible paths win, with server IDs breaking ties. If the active path disappears, Pimote switches to an available alternative and resynchronizes live conversation observers. Once on a fallback it keeps that path when an equally short link returns, to avoid interrupting work again.
- Without a route, the origin’s rows leave the live view until it returns. **Commands in flight are never replayed.** If the connection dropped after you sent a command, check the conversation before retrying. A browser stream or download may need to be reopened.
- If a peer is offline, check the IDs, tokens and which side has a URL. Check that the proxy allows WebSocket upgrades on `/_federation/control/v4`. The dialer retries after two seconds by default (`retryMs` at the top level). An online peer with no visible origins may need `import` here or `share` there.

All federation traffic, including conversation interaction, browser video and input, images, reports and downloads, runs over the peer connection. Do not expose a separate tunnel endpoint. Use relative asset links in reports. Apps, voice audio, global settings and provider logins stay local. Hubs, task checkouts and parking dependencies cannot span servers.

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

## Change or disable federation

Restart after changing the file or environment. Remove `federation.json` and restart to disable federation without deleting conversations.
