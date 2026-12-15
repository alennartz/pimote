# Windowed transcripts over WebSocket

For a root session, send `transcript: {}` on **every** `open_session`, including reconnects, to attach without history. Omit `transcript` for the original full-context delivery. To get a first page in the same round trip:

```json
{ "type": "open_session", "id": "open", "sessionId": "s", "transcript": { "initial": { "anchor": { "kind": "tail" }, "count": 12 } } }
```

Session restoration sends `session_restore` (started), optional `buffered_events`, `transcript_sync`, `connection_restored`, then `session_restore` (completed). Pending extension questions, panels and topology are delivered separately before the open response. Be ready for events **before** the response. The restore mode is `incremental_replay` or `transcript_sync`. The latter never implies a history download beyond `initial`.

`transcript_sync` supplies current session state, active `leafId` (null on an empty tree), replay position, pending steering and chat state, partial message, running tool IDs and running codemode previews when present. Its `window` is present only when requested. `state.messageCount` describes Pi context, not history length. Keep the partial message separate; subsequent deltas extend it. All observers still receive live events. A finalized `message_end` or `custom_entry` carries a lightweight `message` and, when persisted, an `entry` reference. `agent_end` reports the leaf instead of a transcript-sized ID list. A missing parent link means there is a gap to fetch, not that the new message follows the last cached row.

## Read on demand

Use a request ID and an attached session. Read responses return `data` with ordered `entries`. A window also supplies `hasOlder`, `hasNewer`, and the selected `firstId` / `lastId` for paging. No window is retained on the server. Reads never navigate Pi or change the replay cursor.

```json
{ "type": "get_transcript_window", "id": "older", "sessionId": "s", "query": { "anchor": { "kind": "before", "entryId": "a" }, "count": 20, "maxBytes": 65536 } }
```

`query` and `transcript.initial` use the same contract:

| Anchor                                            | Selection                                                                                                                                                   |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `{"kind":"tail"}`                                 | End of the selected path, newest first for selection, returned in tree order.                                                                               |
| `{"kind":"before","entryId":"a"}`                 | Older rows, exclusive.                                                                                                                                      |
| `{"kind":"after","entryId":"a"}`                  | Newer rows, exclusive.                                                                                                                                      |
| `{"kind":"around","entryId":"a"}`                 | Include the target and grow on either side. `anchorId` identifies the resolved row.                                                                         |
| `{"kind":"previous","role":"user","entryId":"a"}` | Find the nearest preceding visible row of this role and return it and older neighbors. Omit `entryId` to search from the end. No `anchorId` means no match. |

- `leafId` selects a path, defaulting to the active one. Use an explicit leaf to browse an inactive branch or pin a path while the agent appends. An anchor must belong to that path. Correlate responses by request ID; a delayed reply need not describe the currently selected path.
- `count` is 1–200 visible rows. A soft `maxBytes` budget (default 256 KiB, maximum 1 MiB) covers serialized entry data. The first row with its results and structural links can exceed it. The envelope, streaming baseline, live events and complete content reads are not byte-limited by this option. Configure WebSocket readers for whole messages, not a fixed page-sized frame.
- `knownEntryIds` (up to 2,048) suppresses message bodies, not references. Cache by session and native entry ID, never by page number or leaf. Merge repeated references by ID. Use `parentId` for continuity. Do not infer adjacency from response order alone.

Every reference has `id`, `parentId`, native `type` and `visible`. Hidden bookkeeping entries preserve links but have no body. Tool results have independent IDs and `ownerEntryId` pointing to the issuing assistant; they carry content but don't count as separate rows. Use this link, not a global tool-call ID. An intervening visible entry outside the selected rows can appear as a reference without its body. Page by `firstId` / `lastId`, not the outermost references. Chat posts keep the post ID. The received user entry links back via `ownerEntryId`; the post's `actionEntryId` identifies the received message for Redo or Fork. Navigating to a result or receipt in a window resolves to its owner.

```json
{ "type": "get_entry_content", "id": "expand", "sessionId": "s", "entryIds": ["a", "b"], "leafId": "z" }
```

`message.deferred` indicates a preview. Fetch complete projected entries in batches of 1–32 IDs. Bare IDs work even after switching branches. Supply `leafId` to obtain the presentation on a particular path and reject off-path entries. Unknown IDs fail the request. Hidden data is not exposed by this operation. Image bytes still use `/i/<sha256>`. A client may prefetch after scrolling settles, prioritize an explicit expansion and evict complete content at any time.

## Recovery

Treat each `transcript_sync` as a fresh baseline, including after tree navigation, compaction or renderer reload. Keep immutable entries and parent links. Recheck path-dependent associations, visibility and presentations for the area being shown by reading it without exclusions; refresh the rest lazily. Compaction is a historical entry, not a limit on scrolling. A `session_replaced` selects a different session cache.

On reconnect send `lastReplayId` and `lastCursor` as usual. If replay is unavailable, resume from the synchronized leaf and fetch any gaps wanted for display. Never advance a replay position from a history read.

The TypeScript contract lives in `shared/src/protocol.ts`. For local projection and serialization measurements, build shared and run `node_modules/.bin/tsx server/scripts/benchmark-transcript.ts SESSION.jsonl [...]` with `pi-parse` on PATH.
