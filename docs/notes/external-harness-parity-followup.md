# External harness parity follow-up

See the [previous handoff update](external-harness-update.md) for the earlier Antigravity integration.

## Done

- **New** in the session chips opens another session in the same folder with the same harness. It keeps the source session open and skips the harness picker. Starting from a folder still offers a choice when multiple harnesses are available.
- External sessions use the existing follow-up queue, staged context, shared countdown, **Hold**, and **Run now** controls. Harness slash commands run separately and leave staged context waiting.
- Git history, thinking summaries, session titles, and reported token usage use the existing session views. Pimote keeps manual titles and restores confirmed model and thinking choices on reopen.
- The manager can find, start, archive, and resume external sessions. If an open runtime exits, the next command can reopen the same conversation without resending an earlier prompt.
- Android call pickers, Contacts, and Assistant shortcuts exclude sessions that do not advertise voice. Those sessions stay in the profile.

## Verified

The session chip tests cover Pi and an external harness with both choices advertised. They check that **New** opens the correct harness without prompting or closing the source. All 226 targeted client tests passed. The chip change is in `c7ff79d3`.

Real Antigravity runs verified the shared countdown in two browsers, staged context across restart, Git patch review, reopen after a runtime exit, manager archive and resume, and picker restoration. The Android debug unit suite passed 211 tests. No deployment or device installation took place.

## Not done

- Antigravity voice remains off until it can match Pimote’s live call experience. Pimote does not offer a turn-based substitute.
- Live steering, child inspection and control, forks from earlier messages, and permanent provider-history deletion remain unavailable. Pimote does not estimate a price when the harness reports only tokens.
- Pi-only commands and extension tools remain in Pi. Antigravity exposes its own advertised commands alongside supported Pimote actions.
