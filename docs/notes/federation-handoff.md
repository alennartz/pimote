# Handoff: Pimote server federation

**Status:** Working, opt-in prototype for fully trusted personal machines. Two iterations are committed in the `pimote` checkout of the `SessionProxying` task. No deployment or merge into `main` was performed. There is no outstanding implementation assignment; the most promising next investigation is the observer lifecycle below.

- `4a4c1a7d` — pre-federation baseline.
- `48c726ee` — first working prototype, including the four-server diamond tests.
- `a0625753` — persistent peer control, native ranked reads, typed session projection and unified WebSocket forwarding. Use `git diff 48c726ee..a0625753` to isolate the second iteration.

Start with the [setup and trust guide](../shipped/federation.md), [codemap](../../codemap.md), [glossary](../../glossary.md) and [diamond test](../../server/src/federation/diamond.test.ts). Run Git and build commands inside `pimote/`, not the enclosing hub.

## Product intent and constraints

A person connects to one ordinary Pimote server and sees a larger Home, search, session set and rotation. Remote workspaces should feel like additional scan roots. Sending work to one machine can advance the user to a waiting session on another. The browser need not reach those other machines. **Browser sharing, files, images and hosted reports are essential**, not optional extras. Voice and Pimote Apps are out of scope.

- Composition and routing are server-side. No public client protocol changes have been needed. Modest client changes are acceptable if they remove significant complexity or make the execution origin clearer. Don't make clients manage peer connectivity, grants or topology.
- The aggregation graph is directed and transitive. Its effective view is a tree **per consuming server**. In `A → B → D` and `A → C → D`, A selects one route to D; C still sees D when used directly. Back edges must be detected using ancestry **before** duplicate pruning. An outage must not silently select a different mapped user through the other branch. Reservations currently survive disconnection, not aggregator restart.
- A persistent server UUID plus an origin-local ID names a resource independently of its route. Synthetic paths are addresses, not local filesystem paths. The origin owns execution, open membership, participation, parking and locks. The front server owns combined selection, order and rotation preferences. Mapping a user connects identities, not entire views.
- Future intent is independently directed, partial grants between servers, with local user management layered on top. **Not implemented:** today's peer token grants full access, ordinary usernames are self-declared, and remote interactive content is served under the front server's origin. Mapping is not authorization. Do not deploy across trust boundaries.
- WebSockets + HTTP were chosen over HTTP/2 or a broker. No NATS, session replication, general-purpose multiplexer or agent messaging in this iteration. The separate `Agent messaging` workspace and `docs/designs/nats-peer-messaging.md` are exploratory, **not** requirements or settled architecture. Offline message delivery is a separate problem from interactive commands; never replay an uncertain mutation automatically.

## How it works now

Paths below are relative to `server/src/`.

| Concern                        | Entry points and invariants                                                                                                                                                                                                                                                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Boot and discovery             | `index.ts`, `server.ts`, `federation/{config,server,topology,control}.ts`. `PIMOTE_FEDERATION` points to a separate JSON file. One authenticated `/_federation/control/v1` WebSocket per configured upstream pushes topology even with zero browsers and carries shared read requests. A restarting peer's unready greeting must not withdraw a reserved subtree. |
| Local vs remote commands       | `ws-handler.ts` validates commands once. `federation/gateway.ts` intercepts composition and delegation; ordinary local operations stay native. `federation/peer.ts` correlates requests per socket. Losing a socket fails pending requests rather than retrying them.                                                                                             |
| Catalog                        | `workspace-listing.ts`, `workspace-search.ts`, `task-index.ts` compute native keys and pin ordering. `federation/{catalog,workspaces,workspaces-tasks}.ts` merge ranked contributions, not public pages. Deep pages still fetch up to `offset + limit` candidates per origin. Don't reconstruct ranking from display metadata.                                    |
| Membership and rotation        | `federation/{profile,profile-store}.ts`, `rotation.ts`, `user-profiles.ts`. The combined order and selection live separately from origin membership so local garbage collection can't erase remote positions. The front's live auto-advance preference controls receipts, including changes made on another device.                                               |
| Session and asset presentation | `federation/{identity,frames,session-content}.ts`, `session-resync.ts`. Project typed addresses and content, not arbitrary fields inside tool arguments, results or extension data. Translate snapshot content **before** JSON chunking so offsets and frame budgets remain valid.                                                                                |
| Interactive traffic            | `federation/surfaces.ts` authenticates and tunnels observer and browser upgrades hop by hop. Only the origin accepts the socket and checks browser attachment/key. Files and reports stream over HTTP; staged images transfer to the executing origin.                                                                                                            |

## Best next investigation: can observers be lazy?

The control link is server-scoped, but `Gateway.reconcile()` still eagerly opens **one observer socket per browser per selected remote origin**, even on Home. That socket is not just for chat: it supplies the mapped profile, workspace deltas, rotation events and the observer identity used by `Control.read()` and `WsHandler.readContribution()`. Ranked reads use the observer's listing pin. Simply delaying `connectPeer()` until `open_session` would break discovery and restore.

Before changing it, trace a cold Home load, a second tab for the same user, a session open and a branch reconnect. Measure socket count and duplicated reads. Compare today's design with sharing user-scoped subscriptions on the control link while keeping listing pins, browser authorization, replay cursors and interactive observers client-scoped. Require a concrete simplification or measured benefit: a new logical channel manager could be worse than keeping the sockets.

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

At `a0625753`: **2,486 server tests passed, one skipped**; lint and type-check hooks passed. The diamond suite launches four real loopback processes with isolated homes and no provider credentials. It verifies identical checkout paths, two-hop user mapping and shell execution, shared membership, selection and rotation, route loss/recovery and cycle rejection. `surfaces.test.ts` covers multi-hop transport with test endpoints; `frames.test.ts` covers large root/child resync and opaque data.

The unchanged web client was also exercised against two isolated servers: both workspaces appeared, both drafts restored after reload, parking a remote draft advanced to the local one, and stopping the upstream removed only its rows. This was not a live-provider, real remote-browser or production reverse-proxy deployment test. The temporary servers were stopped.
