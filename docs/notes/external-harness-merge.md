# Next large merge from main: external harnesses

**Measure how much work it takes to adopt a new Pimote feature, not just how many files conflict.** Pi is the native harness. Keep its deep integrations. Claude and Antigravity should inherit as much Pimote behavior as their runtimes permit, without a parallel implementation of each feature.

## Baseline

The merge of `6eb61e41` into `claude-code` (`90be60bd`) covered 370 incoming commits. Against that same tip, the preview went from 53 conflicting files to 54 after the pre-merge extraction (`41de84ad`). Adding the Claude adapter itself had contributed only one new conflicting file, a docs test. The expensive part was reconciling two ways of handling a conversation in the application. The shared catalog landed afterward (`1841e421`). The next small merge (`ff83b196`, through `50d9a50a`) moved usage into the message footer: Pi cost and token-only usage both had to survive.

## Before resolving conflicts

Record both tips and their merge base. Preview with `git merge-tree --write-tree --name-only HEAD main`. Also read `git log --no-merges --oneline HEAD..main` and `git diff --name-status HEAD...main`. **Look at new files and replacements for deleted UI, even when Git merges them cleanly.** Last time, a new Android queue used all open conversations while the picker indexed only voice-capable ones.

For each incoming conversation feature, identify which applies:

- **Inherited:** the shared path already works for Pi and external conversations. Verify it.
- **Runtime-specific:** the harness must provide a capability. Keep Pi’s full behavior and expose the best supported external behavior. For example, steer Pi during a turn but queue a follow-up for a harness without steering.
- **Missed shared behavior:** the feature only works for Pi because it looks up a Pi slot, session file or tree directly. Fix the shared operation rather than adding another harness check at every caller.

## Where to look

- **Server routing:** `server/src/ws-handler.ts`, `index.ts` and `server.ts` still know the most about both implementations. Count new special cases here. Check that Manager, WebSocket and rotation actions apply the same workspace admission, archive approval, busy checks, profile unlinking and notifications. An external conversation must not be overlooked when retiring a task.
- **Discovery and identity:** check `conversation-catalog.ts` and `workspace-listing.ts` against a mixed workspace. Compare search, counts, archive filtering and harness selection. Verify origin-qualified IDs at the client, local IDs in storage, Manager privacy, and same-harness follow-ups.
- **Conversation continuity:** exercise two observers, a cold reopen without resending, replay and paged history. Check that incoming agent messages don't consume staged user context. For shared tools, compare Pi and MCP behavior, permissions and conversation scope.
- **Client policy:** check `client/src/lib/composer-policy.ts` and `conversation-harness.ts` before adding view-specific decisions. Test deep links before feature discovery, keyboard and touch delivery, attachments, cancellation, fork eligibility, and phone, car and watch controls. A server-wide capability alone does not establish conversation support.

Use the same behavior scenarios with native Pi and a deterministic external harness. Distinguish offline checks from live provider and device runs. Leave the Pi-specific subagent SDK intact until a real second implementation demonstrates what needs to vary.

## Record the result

Name one feature that worked unchanged and the most expensive one that didn't. Record which shared operations needed edits, any duplicated policy, and gaps that tests missed. If the same decision recurs across callers, that's the next refactor candidate. Prefer changes that would still improve Pimote if external adapters disappeared.
