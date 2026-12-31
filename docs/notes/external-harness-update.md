# External harness handoff update

This update follows the [original handoff](external-harness-handoff.md). See the [parity follow-up](external-harness-parity-followup.md) for the latest changes and limits. Antigravity is the beta harness. Claude Code and Codex are deferred. Pi remains the default.

## Implemented

- Replaced the dedicated Antigravity page and socket with the normal Pimote conversation UI and WebSocket. Pimote owns the live slot, display history, and observer replay. The harness owns conversation context. Reopen targets the original conversation and never resends an interrupted prompt.
- Added a public `@pimote/sdk` adapter contract and a standalone ACP v1 helper. The Antigravity adapter owns launch, sign-in, and permission defaults. MCP still uses the existing Pimote HTTP listener.
- Replaced PWA checks for Pi with server-advertised conversation features. The server supplies the harness list and default. The live conversation supplies its negotiated features. An unknown conversation opened by deep link waits for those features before showing optional controls. Pi’s implementation stays native.
- Added composer suggestions for slash commands advertised by the harness. The shared ACP helper reads the command list. Pimote submits a selection as a prompt, without invoking a native Pi command of the same name.
- Added Antigravity model and thinking pickers, image prompts, and context-window usage. Pimote restores its last confirmed picker choices on cold reopen when the harness still offers them. It shows the settings reported by the harness. Pimote does not infer cost.
- Added `make install-antigravity` and included it in local `make deploy`. Antigravity auto-approves tool requests by default. Set `PIMOTE_ANTIGRAVITY_SKIP_PERMISSIONS=0` to restore requests from the harness.

## Verified

With the real `agy` 1.5.27, two browsers observed one tool approval, and the same conversation recalled context after a Pimote restart. A model change reached both browsers. In the parity check, Antigravity accepted **Low** thinking and correctly identified a blue image sent through the normal composer. Desktop and mobile web views showed context usage without a dollar amount.

The capability checkpoint is in `2e537aba` and `9a26606c`. The build, type checks, 24 adapter tests, and targeted server and client tests passed. Remaining full-suite failures either reproduced on unchanged code or passed on focused rerun. Verification used an isolated server. The checkpoint did not include a deployment.

The real CLI advertised `/compact` and `/plan` in the Pimote composer. A browser submitted `/compact` to Antigravity and recovered the advertised suggestions after an isolated server restart. Pi kept its own suggestions.

The existing **Fork from this message** action can copy the whole Antigravity conversation when the final assistant reply is the transcript tip. The copy opens as a separate conversation. The real CLI recalled context after a whole-conversation fork. It supplied no message-level fork cursors in that probe.

Antigravity uses the existing folder instruction editor and `@` path suggestions. A live browser edit changed the next reply in the same conversation. A selected path reached Antigravity as literal prompt text, and Antigravity read the file itself.

The report, file download, and configured Apps tools now use the same server operations over MCP. In the real PWA, Antigravity opened a report tab and offered a one-shot download. The original conversation recovered both after restart. Apps tools were tested without a live Caddy gateway.

External conversations now use the normal Follow up control, approval and completion notifications, and Git change review. In the real PWA, a follow-up ran after an Antigravity edit. The change view showed the README patch after restart. The PWA also displayed the harness title and its published thinking summary.

The existing desktop and mobile usage disclosures show the recorded token totals without a cost when the harness does not report one. The real browser recovered the same Antigravity conversation after its isolated runtime exited, recalled the test word, and kept both turns’ totals. Worktree hub disband now checks managed external conversations before it removes a checkout.

The Pimote manager can start a registered harness and find, archive, or resume its saved conversations. A real Antigravity conversation kept its identity and recalled context after manager archive and resume.

**With next message** keeps attributed posts for the next ordinary prompt. In the live browser, a staged message survived restart, `/compact` left it waiting, and the next ordinary prompt used it once. Folder activity includes both Pi and external conversations. Two real browsers shared an Antigravity kickoff. One browser held it, another added attributed context, and **Run now** sent one turn without duplicating either user post.

Android’s voice-only surfaces use the conversation features sent by the server. External conversations without voice support stay in the profile and do not appear in the call pickers. The current CLI restored Pimote’s selected model and thinking level after a cold reopen, although a direct ACP reopen had reset both.

## Not implemented

- External forks from earlier messages.
- Mid-turn steering and child inspection and control. An overlapping ACP prompt did not preserve turn boundaries. A real child returned a tool result but supplied no child stream or controls.
- External conversation cost and arbitrary Pi extension tools and dialogs. Antigravity did not report a price in the tested ACP turns.
- Voice calls. Antigravity accepted a WAV prompt, but that did not provide duplex audio or the Pimote call lifecycle.
- Automatic idle reaping for Antigravity. Its in-session schedules can depend on the live runtime. Pimote has no ACP activity signal for that work.
- Switching harnesses inside a conversation or permanent deletion of external history. Archive still preserves that history.
- Migration of Pi’s implementation behind the external adapter contract.
