# Manual Testing — session-recorder

## Smoke Suite

This run focused on the recorder and adjacent paths in [the persistent plan](../../../tools/manual-test/PLAN.md):

- **1. Connect and open a session:** Render the dashboard and reach a disposable session in the PWA.
- **2. Prompt → streamed assistant response:** Send scripted PWA prompts and observe completed responses and real file tools.
- **4. Shared session observers:** Keep two browser observers on one recorded history and inspect independent anchors.
- **12. Dashboard: workspaces, hubs, and manager:** Discover a disposable hub and reach archived history from the dashboard.
- **15. Inspect and chat with a live subagent view:** Open hub-member and outside-checkout child views.

These are subsets of the named journeys. Other smoke journeys were outside this focused run.

## Topic-Specific Tests

- **Recording and comparison:** Capture a dirty and staged baseline, root and child edits, a revert, rename and commit. Compare recorded trees and preserve the real index.
- **Hub filter:** Check the member child's initial filter, repository combinations, projected files and stops, and pinned endpoints.
- **Review and anchors:** Follow the approved summary, tree, patch, seek and range flow. Check reverse ranges, independent endpoint jumps, pointer and keyboard controls, unchanged latest anchors, and two observers.
- **Child histories:** Capture an unwatched held nested child before its first edit. Check shared outside history, direct-member history, missing-child handling and child teardown.
- **Availability and lifecycle:** Check empty, unavailable and abandoned states. Remove a fixture transcript temporarily to check an unavailable anchor. Review archived histories without reopening. Reconnect, restart, fork and delete one fixture root.
- **Mobile review:** Check file-to-patch navigation, timeline controls, swipes, long-press cancellation and transcript actions in narrow and short landscape viewports.

## Tools

- Reused: `agent-browser`, `tools/manual-test/ux-shots/`, `tools/manual-test/subagents/`, and the prior Step 12 disposable fixture and scenes.
- New: none.
- Improved: the disposable Step 12 scripts gained hub-filter, two-observer, availability and anchor checks. The ref check was updated for the current `session-history-v2` namespace. These temporary scripts are not repository tools.

## Harness Limitations

The fixture uses a deterministic model with the real PWA, server, Git and my-pi provider. It cannot prove external-provider timing or production-load races at child turn boundaries. It uses isolated local Git repositories and loopback sockets, not a deployed network. Chromium emulates touch and mobile viewports. No physical phone or mobile browser engine was tested. The parent approved these limits before execution.

The run did not exercise detached HEAD, oversized or binary patches, real provider login, or physical-device push. The focused smoke entries did not cover every behavior in their full persistent journeys. The scripts and screenshots under `/tmp` are disposable evidence, not a permanent automated driver.

## Results

Pimote source was `cf24764e3057cd4def90a80cbf25363c0a8dd03d`. my-pi was `d0c2e450a7fbdf222a1b6a5b502fe10425e36b85`. Both were fresh disposable clones. `npm ci` and `npm run build` passed. The initial plan commit hook failed because the fresh clone lacked patched dependencies and `shared/dist`. The build produced those prerequisites, and the hook passed on retry. No production source was changed.

The disposable evidence root was `/tmp/pimote-recorder-manual.vnwrd7K9`. Its command lines, logs and screenshots are not permanent. The loopback fixture uses real Git repositories and the real my-pi provider. Its model replies are scripted.

### Smoke results

| Journey                | Result                                                                                                                                                                                                                        |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Connect and open    | **pass, subset.** The UX runner opened the dashboard, created a fixture session through its WebSocket probe, and navigated the PWA to that session. It did not test starting or closing from a dashboard row. Looks coherent. |
| 2. Prompt and response | **pass, subset.** The UX runner submitted four prompts through the composer. The PWA showed the scripted responses and completed write and bash tools. It did not measure live-provider streaming. Looks coherent.            |
| 4. Shared observers    | **pass, subset.** Desktop and mobile browsers selected different points in the same root history. Each opened its exact transcript point without moving the other observer's selection. Looks coherent.                       |
| 12. Dashboard and hub  | **pass, subset.** The probe discovered the direct hub member. The dashboard exposed archived history through the session context action. Looks coherent.                                                                      |
| 15. Child views        | **pass, subset.** Desktop opened the member child and mobile opened the outside child while the desktop observer remained open. Both reached the appropriate history. Looks coherent.                                         |

### Topic results

- **Recording and comparison — pass.** The loopback fixture captured the dirty baseline, root edit, revert, rename and a real fixture commit. The net comparison excluded the reverted file and counted the rename once. Staged blobs and cached diffs in root and outside repositories stayed unchanged. The previous Step 12 driver initially looked for the old ref namespace. Updating that disposable check exposed the retained v2 refs and the full rerun passed.
- **Hub filter — pass.** The member child started with only its member selected. Selecting both repositories, root only, and none changed the files and projected stop count. A reverse range retained its pin and exact end anchor after filtering. Looks coherent.
- **Review and anchors — pass with deferred presentation difference.** Summary, file selection, seek, pointer scrubbing, right-click, keyboard context menu, reverse range, endpoint jumps and return from transcript worked on desktop. An unchanged latest raw capture opened its own anchor even when it shared a visible stop. Two concurrent observers kept independent points. The patch presentation differs from the approved mock, as described in Open Issues. The rest of the flow looks coherent.
- **Child histories — pass.** An unwatched held nested child obtained an outside baseline before its first edit. Two outside children shared that timeline. The member child used filtered root history. An unknown child returned unavailable, and teardown preserved recorded history. The exact nested-child transcript entry was read. Looks coherent.
- **Availability and lifecycle — pass.** An unavailable member produced an unavailable capture and a visible gap, not file deletions. An empty fork showed no changes and offered no transcript action for its baseline. An abandoned point opened a read-only transcript without a navigation command. A temporarily missing fixture child transcript showed an unavailable anchor. Archived root and outside histories survived reconnect and restart without reopening. A fork got independent histories. Deleting the fixture root released its refs while the fork's refs survived. Looks coherent.
- **Mobile review — pass.** At 390×844, file-to-patch and return, reverse range, exact anchors and visible control bounds worked. Injected touch events confirmed horizontal seek, vertical non-seek, movement cancellation and long-press menu behavior. At 844×390 with coarse-pointer emulation, controls fit and horizontal and vertical touch behavior passed. The shared patch presentation difference is deferred.

### Commands and visual evidence

Set `R=/tmp/pimote-recorder-manual.vnwrd7K9`. `run-logged` supplies isolated HOME, XDG, Pi, npm and Git configuration. The checked-in UX runner and temporary scenes started loopback servers:

```sh
$R/run-logged pimote workspace-registry npm run build
$R/run-logged pimote workspace-linked env MY_PI_PATH=$R/my-pi AGENT_BROWSER_EXECUTABLE_PATH=/home/alenna/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell AGENT_BROWSER_SOCKET_DIR=$R/step12/socket-journey STEP12_BROWSER=1 STEP12_KEEP_DESKTOP=1 node $R/step12/journey.mjs
$R/run-logged pimote workspace-linked env MY_PI_PATH=$R/my-pi AGENT_BROWSER_EXECUTABLE_PATH=/home/alenna/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell AGENT_BROWSER_SOCKET_DIR=$R/step12/socket-desktop STEP12_RENAME_ZERO=1 STEP12_COARSE=1 STEP12_COARSE_SHOT=$R/step12/screenshots/landscape.png node tools/manual-test/ux-shots/run.mjs $R/step12/viewport-scene.mjs --viewport 1440x900 --out $R/step12/screenshots/desktop.png
$R/run-logged pimote workspace-linked env MY_PI_PATH=$R/my-pi AGENT_BROWSER_EXECUTABLE_PATH=/home/alenna/.cache/ms-playwright/chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell AGENT_BROWSER_SOCKET_DIR=$R/step12/socket-mobile STEP12_TOUCH=1 node tools/manual-test/ux-shots/run.mjs $R/step12/viewport-scene.mjs --viewport 390x844 --out $R/step12/screenshots/mobile.png
```

The passing loopback log was `logs/20261208T103206.393111316-pimote.log`. The passing desktop and mobile logs were `logs/20261208T103539.600463224-pimote.log` and `logs/20261208T103047.850452463-pimote.log`. The run compared the PWA with the approved review mock. Screenshots were in `step12/screenshots/` and `step12/journey-q6JPDu/screenshots/`.

## Plan Updates

Added journey 16, **Review session changes**, as a primary journey.

## Feature Map Updates

Created the previously absent `tools/manual-test/featuremap.md`. Added session change history and recorded proof gaps for PWA installation, external-process conflict and per-message speech.

## Open Issues

- **Deferred: patch presentation.** The current raw unified patch view is accepted. The approved mock shows separate old/new line-number gutters and full-width colored change rows. The PWA shows raw unified Git headers and hunk text, without those gutters, and colors only the changed text. Reviewers cannot scan old/new line positions as depicted. Old/new gutters and full-width changed-row backgrounds are deferred. The disposable evidence included `step12/screenshots/mock-desktop.png`, `desktop-summary.png` and `mobile-patch.png`.
