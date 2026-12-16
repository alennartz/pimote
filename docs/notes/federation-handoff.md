# Handoff: Pimote server federation

**Status:** Working, opt-in prototype for fully trusted personal machines. The `pimote` checkout of the `SessionProxying` task includes two implementation iterations and on-demand observer sockets. No deployment or merge into `main` was performed.

- `4a4c1a7d` — pre-federation baseline.
- `48c726ee` — first working prototype, including the four-server diamond tests.
- `a0625753` — persistent peer control, native ranked reads, typed session projection and unified WebSocket forwarding. Use `git diff 48c726ee..a0625753` to isolate the second iteration.

Start with the [setup and trust guide](../shipped/federation.md), [codemap](../../codemap.md), [glossary](../../glossary.md) and [diamond test](../../server/src/federation/diamond.test.ts). Run Git and build commands inside `pimote/`, not the enclosing hub.

## Product intent and constraints

A person connects to one ordinary Pimote server and sees a larger Home, search, session set and rotation. Remote workspaces should feel like additional scan roots. Sending work to one machine can advance the user to a waiting session on another. The browser need not reach those other machines. **Browser sharing, files, images and hosted reports are essential**, not optional extras. Voice and Pimote Apps are out of scope.

- Composition and routing are server-side. No public client protocol changes have been needed. Modest client changes are acceptable if they remove significant complexity or make the execution origin clearer. Don't make clients manage peer connectivity, grants or topology.
- The aggregation graph is directed and transitive. Its effective view is a tree **per consuming server**. In `A → B → D` and `A → C → D`, A selects one route to D; C still sees D when used directly. Back edges must be detected using ancestry **before** duplicate pruning. An outage must not silently select a different mapped user through the other branch. Reservations currently survive disconnection, not aggregator restart.
- A persistent server UUID plus an origin-local ID names a resource independently of its route. Synthetic paths are addresses, not local filesystem paths. The origin owns execution, open membership, participation, parking and locks. The front server owns combined selection, order and rotation preferences. Mapping a user connects identities, not entire views.
- Authentication belongs to the network or reverse proxy. Pimote does not issue or verify peer credentials. Each outgoing link can supply proxy headers, with `$NAME` resolved from the server environment at startup. Username mapping is independent of access: `upstreams[].users` selects an upstream profile, not permissions. Remote interactive content is served under the front server's origin. Do not deploy across trust boundaries.
- WebSockets + HTTP were chosen over HTTP/2 or a broker. No NATS, session replication, general-purpose multiplexer or agent messaging in this iteration. The separate `Agent messaging` workspace and `docs/designs/nats-peer-messaging.md` are exploratory, **not** requirements or settled architecture. Offline message delivery is a separate problem from interactive commands; never replay an uncertain mutation automatically.

## How it works now

Paths below are relative to `server/src/`.

| Concern                        | Entry points and invariants                                                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boot and discovery             | `index.ts`, `server.ts`, `federation/{config,server,topology,control}.ts`. `federation.json` next to `config.json` enables federation; `{}` suffices for a receiving server. One `/_federation/control/v2` WebSocket per configured upstream pushes topology even with zero browsers and carries shared read requests. A restarting peer's unready greeting must not withdraw a reserved subtree. |
| Local vs remote commands       | `ws-handler.ts` validates commands once. `federation/gateway.ts` intercepts composition and delegation; ordinary local operations stay native. `federation/peer.ts` correlates requests per socket. Losing a socket fails pending requests rather than retrying them.                                                                                                                             |
| Catalog                        | `workspace-listing.ts`, `workspace-search.ts`, `task-index.ts` compute native keys and pin ordering. `federation/{catalog,workspaces,workspaces-tasks}.ts` merge ranked contributions, not public pages. Deep pages still fetch up to `offset + limit` candidates per origin. Don't reconstruct ranking from display metadata.                                                                    |
| Membership and rotation        | `federation/{profile,profile-store}.ts`, `rotation.ts`, `user-profiles.ts`. The combined order and selection live separately from origin membership so local garbage collection can't erase remote positions. The front's live auto-advance preference controls receipts, including changes made on another device.                                                                               |
| Session and asset presentation | `federation/{identity,frames,session-content}.ts`, `session-resync.ts`. Project typed addresses and content, not arbitrary fields inside tool arguments, results or extension data. Translate snapshot content **before** JSON chunking so offsets and frame budgets remain valid.                                                                                                                |
| Interactive traffic            | `federation/surfaces.ts` applies the next hop's headers and tunnels observer and browser upgrades hop by hop. Only the origin accepts the socket and checks browser attachment/key. Files and reports stream over HTTP; staged images transfer to the executing origin.                                                                                                                           |

## Observer lifecycle

Each browser has a logical watch per selected origin. `control.ts` binds each watch to one incoming link, maps the user at each hop and carries ranked reads and passive events. The origin registers a normal `WsHandler` immediately, so restore, membership, rotation and workspace deltas work before any dedicated socket opens. Watches do not share listing pins or deduplicate reads across tabs.

In `observer.ts`, the first native command to that origin opens one dedicated socket. The origin matches the watch and client ID and switches the same handler to the new transport. The watch already holds the mapped user. The front waits for the control link's `active` marker before consuming interactive frames. The socket stays open until that tab or route disconnects. Losing the route releases its watches; reconnect starts passive again and never resends commands.

The diamond test counts outgoing WebSocket upgrades at every hop. With two Home tabs the four-server diamond went from 12 upgrades to 4 (one per configured edge). Concurrent commands from one tab to the two-hop leaf add just 2 upgrades. Use matching builds and allow the v2 control path through any proxy.

The second iteration **added 429 net production lines** despite removing duplicate ranking, the generic `Frame` dictionary, recursive field rewriting and one relay. Most of the new responsibility is explicit projection and persistent control. The priority is fewer independently maintained rules, not a line-count target. If revisiting resource references, compare a small typed client change against the ongoing cost of maintaining every protocol projection.

## Verification baseline

Use the repo's supported Node 26.14+ toolchain. On this machine the default shell used Node 25; `export PATH="$HOME/.nvm/versions/node/v26.14.0/bin:$PATH"` selected the working version. For a fresh checkout, from `pimote/`:

```sh
npm ci
npm run patch:dependencies
npm run build -w @pimote/sdk
npm run build:shared
(cd server && ../node_modules/.bin/vitest run src/federation)
(cd server && ../node_modules/.bin/vitest run --maxWorkers=5)
```

With on-demand observer sockets and external authentication: **2,488 server tests passed, one skipped**; lint and type-check hooks passed. The diamond suite launches four real loopback processes with isolated homes and no provider credentials. It verifies identical checkout paths, two-hop user mapping and shell execution, shared membership, selection and rotation, route loss/recovery and cycle rejection. `surfaces.test.ts` covers multi-hop transport with test endpoints; `frames.test.ts` covers large root/child resync and opaque data.

Before the observer optimization, the unchanged web client was also exercised against two isolated servers: both workspaces appeared, both drafts restored after reload, parking a remote draft advanced to the local one, and stopping the upstream removed only its rows. This was not a live-provider, real remote-browser or production reverse-proxy deployment test. The temporary servers were stopped.
