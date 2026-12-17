# Pimote for Android — implementation plan

> Historical plan. The [Android sign-in handoff](../notes/android-auth-handoff.md) supersedes the WebView, bridge and in-page Telecom sections.

**First milestone:** With the phone locked and Pimote not running, receive a real agent question, choose **Open on watch**, and answer that exact question in the existing Wear OS app. The response appears on the desktop. No WebView, new watch installation identity or always-on socket should be necessary for this proof.

**Release goal:** Upgrade Pimote Calls in place to **Pimote**. One phone installation replaces the per-server PWAs. It opens the last server, receives alerts from all enabled servers, and uses the same native calling stack as Drive and Android Auto. Browsing another server must not move a call, redirect a shortcut or silently change the car's destination.

## Ownership

- **Web client:** Load the selected server's Svelte client over HTTPS, not a copy in the APK. Keep Home, session rotation, conversations, settings, navigation, read detection and the normal WebSocket in Svelte. Keep browser voice and Web Push for ordinary browsers. No parallel Kotlin session UI or transcript mirror.
- **Phone:** Own saved connections, device permissions, native notifications, system intents, file transfer and Telecom. Keep `com.pimote.android` and its signing identity. Retain native Setup, Drive, in-call UI, Assistant and the projected car UI. No permanent second navigation bar.
- **Watch:** Remain independently authenticated and connected when in use. The phone supplies a destination, never an answer, credential or transcript. Wear resolves the live decision before acting.
- **Server:** Continue to own profiles, selection, rotation, the voice call holder and pending notifications. Start with the [existing protocol](../../shared/src/protocol.ts). No new push relay, federation behavior or device-sync service in this release.

## 0. Prove three things before committing to the shell

Run these in parallel in opt-in debug paths. Keep the Calls launcher and PWA working. Record device/OS, WebView and library versions, server configuration **type**, observed delivery latency and failure modes. Do not record credentials, endpoints with secrets or message bodies.

### A. Real background delivery

1. In `:app`, try the [UnifiedPush connector](https://unifiedpush.org/kdoc/connector/) with its [embedded FCM distributor](https://unifiedpush.org/kdoc/embedded_fcm_distributor/) on a physical Play Services phone. Use a persisted opaque registration instance per server/profile. Fetch `/api/vapid-key`; map the returned push endpoint and encryption keys to `register_push` on that profile's socket. Start with connector 3.3.6 and distributor 3.1.0 as candidates, verifying their release artifacts and compatibility before pinning ([earlier registration failure](https://github.com/Mercurygram/Mercurygram/issues/168)).
2. Generate idle, interaction and download pushes with the real server. Verify decrypted content and routing, not just an HTTP success. Repeat after receiver teardown, ordinary process death, reboot/unlock and Doze. Measure delays; Android force-stop is a separate negative case. Disable the eager `PimoteApp` connection in the debug receiver test; prove the push works with no native or browser socket.
3. Register two independent VAPID keys. Deliver interleaved alerts, restart, rotate a key, refresh an endpoint and remove one registration. The other must keep working. Test notification permission denial, offline recovery and registration timeout.

**If unreliable:** compare an installed UnifiedPush distributor using the same server contract. Keep browser alerts available. Do not substitute polling or a persistent foreground socket; a proprietary sender or relay requires a separate decision.

### B. Exact watch handoff

Start with a synthetic native alert, then join it to A. Add a watch-only action via `NotificationCompat.WearableExtender` and a distinct immutable phone activity `PendingIntent` per destination. Follow [Android's bridged action pattern](https://developer.android.com/training/wearables/notifications): the action runs on the **phone**, which calls [RemoteActivityHelper](https://developer.android.com/reference/androidx/wear/remote/interactions/RemoteActivityHelper). The normal phone tap remains independent.

Use a browsable `ACTION_VIEW` URI: extras and explicit packages are stripped. Carry only a non-secret connection discriminator and session reference, not a phone-local row ID the watch cannot resolve. Treat the link as untrusted navigation. Verify the configured origin/profile, fetch the current rotation and open only a matching eligible row. Never sign in, submit, dial or change servers from link data. Avoid broadcasting to multiple watches when the intended target is ambiguous.

Test `MainActivity` cold start and `onNewIntent`, phone locked/unlocked, watch asleep/already viewing another session, two pending questions, missing watch app, mismatched profile, offline and already-resolved alerts. **Pass only if the actual paired devices open the right session without unlocking the phone.** If cross-package launch fails, keep mirroring and opening on phone; evaluate the companion migration below before promising direct watch access.

### C. Login and WebView isolation

Test both network-authenticated HTTPS and the actual Cloudflare Access deployment, not a mock login page. Start with separate native and web login sessions. Exercise HTML, assets, protected fetches, `/ws`, `/ws/browser`, reports, downloads and simultaneous native speechmux signaling. Expire and revoke access, restart the app and recover the intended route after sign-in. Distinguish offline from sign-in required; do not loop on redirects.

The phone's OkHttp interceptor does not authenticate WebView sockets. [WebView header interception](https://developer.android.com/reference/androidx/webkit/HeaderInterceptor) excludes WebSockets. Neither a Custom Tab login nor a [Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) bearer token establishes a WebView cookie by itself. Prove a supported login that yields a working web session; never inject service secrets into JavaScript. If the required identity provider blocks embedded login, keep browser launch plus native calls/alerts and resolve a supported sign-in handoff before replacing the launcher.

Also prove that agent-authored `/s/` and `/s/~origin/` content cannot invoke native capabilities, including through redirects, frames and popups. These reports can share the app origin. A hostname allowlist alone is insufficient. Keep them outside the privileged renderer; require stronger content isolation if that cannot be guaranteed.

## Delivery slices

A + B establish the first device milestone. Build 1–2 without waiting for C. Gate 3 on C. The native call changes in 4 can start after 1; integrate them with the web controls after 3. Do not switch the default launcher until 5 passes.

**Planning estimate:** 2–4 engineering days for the device proofs, 6–10 for saved connections and native alerts, 6–10 for the shell and voice, 3–6 for migration and device checks. Re-estimate after the proofs. The 17–30 day range assumes access to the paired devices and a working login, delivery and watch launch path; a new authentication exchange or watch package migration is not included.

### 1. Give every operation a destination

- Migrate `SettingsImpl`'s single DataStore entry once, preserving the normalized username and Keystore-protected credentials. Store a stable local ID, label, canonical origin, profile, authentication reference and alert preference. Initially select the migrated entry for both browsing and driving. Keep browser selection, driving default and active call independent. A Pimote username selects a profile; it is not authentication.
- Scope local work to the saved connection and its current identity. Replacing the origin/profile invalidates old callbacks, notification intents and shortcuts. Never resolve a bare session ID against whatever server happens to be visible. On removal, cancel local alerts, revoke the local registration, attempt `unregister_push` on the original account and clear its web storage and secrets. Ignore late deliveries. Defer removal during a call on that account.
- Replace `PimoteApp`'s unconditional connection startup and `AppContainer.applyConnectionSettings()` with connections acquired for native work. Reuse `:client` transport and `SessionRepository` where needed. Only Drive, Auto and shortcut discovery need a full directory; registration and receipt do not. Keep shortcut refresh explicit on relevant directory updates. Release unused connections after operations finish.
- Bind `AccessAuthInterceptor` to immutable credentials and explicitly approved TLS destinations. Reject unexpected redirects and signaling hosts. Never inherit credentials from the currently displayed server.

**Exit:** upgrade and restart twice without losing Calls setup. Test two servers with identical usernames, workspace paths and session IDs. No cross-routing, credential reuse or background directory sync on push-only startup.

### 2. Ship native alerts and watch navigation independently

Mirror the [notification contract](../shipped/sessions.md#push-notifications) in `:protocol` and `:app`. Keep the [web tray](../../client/src/lib/notification-tray.ts) as the behavioral reference. Offer the phone browser route until the shell is enabled.

- Maintain registration on permission, key and endpoint changes. Register the new endpoint before retiring the old one. Persist pending work for bounded retry when a server is offline; show failures in the picker. Never trust a push to select a server: use its registration instance and verify the profile.
- Serialize push, click, dismissal and `notification_state` handling per connection. Persist the highest snapshot version and pending IDs. A snapshot prunes resolved alerts, never recreates swiped ones or clears a newer push. Reject delayed, already-cleared pushes. Reconcile on reconnect; don't promise instantaneous clearing while disconnected.
- Keep the latest completion per session; group three or more within a workspace and connection. Update silently, open the newest and preserve the others. Questions and downloads stay separate. Keep session alerts separate from the ongoing-call channel.
- A swipe is local. A tap alone is not `acknowledge_notification`. Acknowledge the exact completion ID on deliberate reading or successful response, never a newer one. Questions clear on resolution; offers clear on withdrawal. Do not change rotation status. The push presentation deliberately omits the interaction request ID and one-shot download URL.
- In `:wear`, route the requested session through `WatchModel` and `Queue.kt` separately from normal resume/Next. Never fall back to the first row on failed lookup. Explain stale or unsupported destinations and offer the phone. Preserve `Sessions.kt`'s `Decision(sessionId, revision, requestId)` validation and no retry of uncertain writes. Consume notification snapshots for equivalent deliberate-read/response acknowledgement, not passive queue refresh.

**Exit:** answer the second of two questions from a locked-phone alert. Answer it first on desktop and repeat: no stale write or unrelated session. Test delayed push after clear, newer push before old snapshot, summary taps, offline reconnect and resolution on another device.

### 3. Host the existing client

- Replace `MainActivity`'s normal Contacts route behind an opt-in switch. Show native setup on first launch, otherwise one WebView. Offer the native picker from Home/Settings and from loading, offline, login failure and incompatible-client screens. Switching replaces the web context, not the calling context. Protect unsent drafts.
- Partition cookies and storage by saved identity. Feature-check WebView multi-profile support; reject unsupported isolation rather than sharing incompatible accounts. Establish the profile before the first theme/store read and socket connection. Route profile changes through one coordinated reset, preserving `GlobalSettingsDialog.svelte`'s old subscription-seed clearing behavior.
- In `client/src/lib/host/`, negotiate a version and named capabilities at document startup. Use [origin-scoped messaging](https://developer.android.com/develop/ui/views/layout/webapps/native-api-access-jsbridge), validate the main frame and message shape, and discard replies after navigation. Bind commands to the loaded connection; never accept arbitrary target origins or credentials. Require native user confirmation for sensitive operations that lack a trusted gesture. No generic RPC.
- In `+layout.svelte`, use native notification status instead of browser subscription prompts. Forward focus/readiness and notification snapshots. Preserve focused in-app delivery; only suppress a download alert when its session can receive the live offer. Route cold taps through existing startup adoption and warm taps through `routeNotificationIntent` after the correct client is ready. Do not replay a tap across a server switch.

**Exit:** open a B alert while viewing A, including during reconnect and process recreation. Return to A with its own profile and drafts. Test old APK/new web client and the reverse: unsupported capabilities give an explicit fallback, never duplicate delivery or dual call ownership.

### 4. Route voice through Telecom

Select a native implementation at `voice-call-store.ts`, above browser WebRTC and `call_bind`. Keep `CallButton.svelte` and the browser implementation. Native owns admission, media, mute, routing and termination; restore state from native after page recreation. Use the existing in-call screen rather than showing competing call UIs.

Keep one process-wide `CallDialer` admission gate. Pin the destination, directory, socket, credentials and peer factory **before** Telecom admission through final release. Use that identity for call events, display, session creation/removal and redial. Guard controls by call ID. Preserve Auto's no-takeover and interrupt confirmation rules. Make handset takeover explicit rather than silently forcing a bind from web content. Review `CallForegroundService.onTaskRemoved()` separately from WebView disposal; it currently hangs up.

Scope Drive confirmations, projected search results and shortcut launches to their originating connection. Reject ambiguous names and stale destinations. Auto **Resume** follows the designated profile's existing selection; **Redial** uses its own history. A watch glance must not move the desktop reader.

**Exit:** switch from A to B during admission, negotiation and active audio. B cannot end A or place a second call. Verify screen lock, WebView recreation, Bluetooth, mute/hold, guarded hangup during reconnect, then a new B call. Verify cold Auto launch and Drive without opening the WebView.

### 5. Replace the PWA on the phone

- Finish Back/history, keyboard and insets, renderer recovery, external links, Apps, provider login, reports and return navigation. Handle multi-image picking and cold/warm Android shares via the existing composer. For `/d/` offers choose the save destination **before** the first GET; stream once, never probe or re-fetch a claimed offer.
- Request notification and call permissions at first use. Keep native alerts opt-in per server. Explain how to disable the old Chrome/PWA subscription on this phone after a test alert; the APK cannot revoke another browser's subscription. Leave other devices untouched.
- Rename the launcher and app label to Pimote. Keep the Drive shortcut, car category and package identity. Retain a recovery path to the server picker, native calling and browser launch independent of a working page. Update [Android setup and device checks](../../mobile/android/README.md) and shipped notification guidance.

**Release checks:** run `make android-test`, `make android-build`, `make android-gradle ARGS=":wear:assembleDebug"`, `make check` and `make test` for the affected clients/server. Extend the existing tray, session notification, watch queue, call and car-host behavior suites. Repeat the locked-phone journey on hardware, test the Desktop Head Unit and verify real vehicle audio while parked with a trusted-source build. Keep the PWA available until each pilot server passes.

## Separate follow-up: deeper companion integration

Only require the [Wear Data Layer](https://developer.android.com/training/wearables/data/overview) if handoff testing or new features justify the migration. Phone and watch currently have different application IDs. Matching IDs and signing certificates would require a new Wear installation, updated OAuth redirect allowlist, reauthorization and Tile/complication migration. Preserve the Kotlin namespace and independent watch auth. Do not copy phone credentials.

Then consider server discovery, explicit **Continue on phone**, watch-initiated calling, inline replies and independent watch delivery with duplicate suppression. Multi-server watch sign-in, an aggregated cross-server inbox, public Play distribution and a native rewrite of the web UI are outside the first release.
