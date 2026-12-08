# Manual Testing — session-recorder

## Smoke Suite

This run focuses on the recorder and its adjacent paths. It exercises these parts of `tools/manual-test/PLAN.md`:

- **1. Connect and open a session:** Open a disposable project and reach its session in the PWA.
- **2. Prompt → streamed assistant response:** Send scripted prompts through the PWA and observe responses and real file tools.
- **4. Shared session observers:** Keep two browser observers attached while each inspects recorded changes and anchors.
- **12. Dashboard: folders, hubs, and manager:** Discover a disposable hub and enter archived session history from the dashboard.
- **15. Inspect and chat with a live subagent view:** Open root, hub-member and outside-checkout child views.

Other smoke journeys do not share the recorder's entry points or state. This focused run does not claim their full coverage.

## Topic-Specific Tests

- **Recording and comparison:** Start with a dirty and staged baseline. Capture root and child edits, a revert, rename and commit. Compare recorded trees and preserve the real index. Use the prior Step 12 loopback fixture and Git.
- **Hub filter:** Open a member child's review. Check initial selection and combinations, projected files, counts and timeline stops. Preserve pinned endpoints while changing filters. Use `agent-browser` and the loopback fixture.
- **Review and anchors:** Follow the approved summary, tree, patch, seek and range flow. Seek before the pin, move endpoints independently, open the exact end anchor, and return. Check observer-local selections with two browsers. Use `agent-browser` and the UX screenshot runner.
- **Child histories:** Record an unwatched held nested child before its first edit. Check shared outside history, direct-member history, missing-child handling and child teardown. Use the real my-pi provider and loopback fixture.
- **Lifecycle:** Review archived root and child histories without reopening. Reconnect, restart, fork and delete one fixture root. Check retention and ref isolation. Use the loopback fixture and `agent-browser`.
- **Mobile review:** Check file-to-patch navigation, timeline controls, horizontal and vertical gestures, long-press cancellation and transcript action at narrow and short landscape sizes. Use `agent-browser` and Chromium touch emulation.

## Tools

- Reused: `agent-browser`, `tools/manual-test/ux-shots/`, `tools/manual-test/subagents/`, and the prior Step 12 disposable fixture and scenes.
- New: none planned.
- Improved: none planned.

## Harness Limitations

The fixture uses a deterministic model with the real PWA, server, Git and my-pi provider. It cannot prove external provider timing or production-load races at child turn boundaries. It uses isolated local Git repositories and loopback sockets, not a deployed network. Chromium emulates touch and mobile viewports. It does not test a physical phone or mobile browser engine. The parent approved these limits before execution.

## Results

Pending.

## Plan Updates

Pending.

## Feature Map Updates

Pending.

## Open Issues

Pending.
