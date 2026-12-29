# DR-101: Keep Android calls independent of the web controls

## Status

Accepted

## Context

The phone menu sat beneath the browser’s entire history. Reaching settings could take dozens of Back gestures. Adding a second set of controls to mobile chat would take space from the transcript, and using a WebView would lose the browser sign-in required by DR-098. Browser calls can lose audio when the page is backgrounded.

## Decision

Keep the Trusted Web Activity. Use its verified, origin-targeted message channel to expose phone settings and drive the existing call controls. Bind each channel to the saved connection that opened it, not the phone’s current selection. Keep credentials, other servers’ identities and the server picker on Android: verifying a self-hosted origin does not entitle it to inspect other connections.

Android owns the entire call, including the server socket, not just the microphone. Otherwise losing the page could still drop the sole voice holder (DR-069). The page renders snapshots and sends controls for a particular call instance. The tap opens the native call screen while the launch activity is foreground, unless the car owns presentation. Returning to the transcript leaves the call running.

## Consequences

The APK and site can still update independently. An app launch must not silently switch to browser calling while the handshake is missing or incomplete: that makes screen-off reliability depend on a startup race. An ordinary browser tab can still place browser calls. Once a native call is requested, a failure must not silently start a second browser call. Actions requiring Android foreground privileges pair an intent with a short-lived request on the verified channel. Neither proves user consent: Chrome can open the calling app without a gesture. Android requires a separate, revocable call grant per saved site and profile, and exposes only calls started through the bridge. Offline recovery remains available from the launcher.
