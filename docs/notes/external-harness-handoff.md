# Handoff: from Antigravity spike to a supported Pimote conversation

See the [handoff update](external-harness-update.md) for what landed and what remains. This note records the plan from the spike.

**Recommended milestone: one durable Antigravity conversation in the normal Pimote PWA.** Start it in a folder, review an edit, close the browser, and return to the same conversation. After a Pimote restart, the harness must still know what you told it. Ship that for one harness before adding a second. Pi stays the default.

## Starting point

The original spike was on branch `acp`, commits `833e2060` and `64f77039`. See the [spike results](antigravity-spike.md) and the product-manager backlog entry `external-coding-harnesses`. The [current run instructions](../shipped/antigravity.md) describe the SDK-based adapter.

- **Keep:** Pimote launches `agy acp --process-per-session` and controls it over ACP v1. It automatically registers its own `/mcp` URL and a conversation-scoped bearer token. Antigravity connects over loopback HTTP to the existing Pimote listener. Do not add a stdio MCP bridge or write global harness configuration.
- **Verified on Linux with `agy` 1.5.27:** cached Google sign-in produced a reply and a model-initiated `pimote_docs` call in the PWA. A direct ACP check verified cancel, a follow-up in the same session, and cold reopen with context. The earlier API-key run returned HTTP 402.
- **Replace:** the spike ties the child process to one browser socket. Disconnect destroys the runtime. The dedicated route has no saved record, replay, or public `@pimote/sdk` adapter contract.

## First task: prove the harness can keep its side of the contract

Use the [run instructions](../shipped/antigravity.md) with the cached Google login and a disposable listed Git folder. Leave `PIMOTE_ANTIGRAVITY_AUTH` unset. Verify sign-in as the **service account**. A successful `session/new` alone does not establish model quota.

| Exercise         | Passing evidence                                                                                                                                                                                                     |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Prompt and tool  | Ask Antigravity to call `pimote_docs` for `docs/shipped/folders.md`. Observe a completed tool call and a generated answer. `tools/list`, plausible prose, and `end_turn` alone do not count.                         |
| Edit and consent | Request an edit that requires approval. Deny it and verify the file stayed unchanged. Repeat, allow once, and compare the displayed edit with `git diff`.                                                            |
| Stop             | Cancel an active prompt, then send another in the same conversation. Killing the process, as the spike's **Stop conversation** does, is not a passing result.                                                        |
| Cold continuity  | Give the model a unique phrase without writing it to a file. Save the external session ID, stop the process, and reopen that ID in a fresh process. Ask for the phrase without sending the old prompt or transcript. |

For controls the spike lacks, use a small ACP driver before changing the PWA. Record advertised capabilities separately from observed behavior, including whether `session/load` replays history. If cold reopen fails, keep Antigravity experimental. Do not conceal the failure by starting a new conversation.

### Repeat the live checks

For the browser checks, start the [experiment](../shipped/antigravity.md) in a disposable Git folder with `README.md` containing `Test marker: original`. Approve the `pimote_docs` request once. Confirm the tool completes and the reply explains scan roots.

For the edit consent check, set `PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS=0` before starting Pimote. Ask Antigravity to run the terminal command `sed -i s/original/verified/ README.md` and not edit the file directly. Deny the command first. Confirm `git diff -- README.md` is empty. Repeat, choose **Allow once**, and confirm the diff changes only `original` to `verified`. This command requested permission with the tested configuration. A direct workspace edit ran without a permission request. Pimote can route Antigravity's requests, not require one for every write.

From a checkout with dependencies installed, run the protocol check as the Pimote service account:

```sh
npm ci --prefix adapters
npm --prefix adapters run smoke:antigravity -- "$(command -v agy)"
```

The script uses the cached Google sign-in. It cancels a streaming turn, verifies a follow-up without creating a new conversation, and loads the original session ID in a fresh process. It checks replay and recall separately. It does not restart Pimote. Browser reconnection and durable Pimote records still need implementation.

## Implementation order

1. **Publish the adapter contract.** Extend the [process-global extension host](../../packages/sdk/docs/authoring.md) so an installed adapter can register through `@pimote/sdk`. Define create, reopen, prompt, cancel, permission response, events, capabilities, and dispose around the verified behavior. Put protocol negotiation, ACP updates, and permission correlation in a shared ACP helper. Keep executable selection, Google sign-in, and CLI quirks in the Antigravity adapter. Prove a separately packaged adapter works without private server imports. Do not migrate Pi to this contract.
2. **Move conversation ownership to Pimote.** Give each external conversation a stable Pimote ID, harness ID, folder, and opaque harness session ID. Persist display history and interrupted-turn state separately from Pi JSONL. The harness owns model context. Give one live slot to the conversation, not to each observer. On reconnect, replay only missing events. On cold reopen, reconcile harness history without duplicating it. Archive releases the runtime but preserves harness history.
3. **Use the normal folder and conversation UI.** Select the harness at creation and label it in conversation lists. Project text, tool status, edits, and pending permissions into the shared transcript. Show only supported controls and enforce the same capabilities on the server. Distinguish canceling a turn from closing a runtime. Remove the experimental socket and page once the normal path passes.
4. **Bind tools to the live slot.** Issue a fresh HTTP MCP grant when a runtime starts or reopens. A browser disconnect must not revoke it while the slot remains live. Revoke it on runtime exit or archive. Keep binary selection under operator control and credentials out of transcripts and logs. Keep `pimote_docs` as the first tool. Add reports or downloads later through existing delivery handlers with explicit artifact roots.

**Code entry points:** `packages/sdk/src/pimote/` (adapter contract), `adapters/acp/` (transport helper), `adapters/antigravity/` (adapter), `server/src/external-conversations.ts` (live slots), `server/src/pimote-mcp.ts` (HTTP grants), and `server/src/conversation-resync.ts` (shared replay delivery).

## Beta release gate

Run the real-account exercises above on the release candidate. Use deterministic fixtures in CI for races and failure paths. Before enabling the adapter for users, also demonstrate:

- Two browsers observe one turn. Either can answer a permission request. Both see it resolve, and a late second answer has no effect.
- Dropping a browser mid-turn does not stop or repeat work. Restarting Pimote mid-turn shows an interruption, never an automatic resend. A failed reopen leaves the original record intact.
- An agent crash clears pending permissions, revokes its MCP grant, and leaves no orphan processes. Missing CLI, expired login, and exhausted quota produce distinct, actionable diagnostics where the harness supplies that evidence.
- Desktop and mobile web clients can create and reopen the conversation. With the adapter disabled, existing Pi-backed conversations still open and behave as before.

Defer a second harness, steering and queues, child controls, voice, and native Android. The beta promise is continuity and safe control of one external harness, not Pi feature parity.
