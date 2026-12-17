# Android sign-in and client independence

## Current architecture

The phone opens the ordinary PWA in a [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity) (TWA). Android Back walks browser history, then returns to the native **Servers** screen in the same task. Each server has **Open** for the web client and **Calls** for native Telecom calls. The phone is the only server and profile selector for native features. Drive, Android Auto, shortcuts and Wear OS follow the selection. Active calls and alert subscriptions stay pinned to their original connections. A notification tap never changes the selection.

- **Browser:** owns sign-in, cookies, passkeys, storage, HTTP, WebSockets, downloads and browser voice. No WebView, JavaScript bridge, document marker or startup handshake. Reports, login pages and the web client have no privileged native channel. Use the browser’s file picker for attachments; the APK no longer accepts Android image shares into a web composer.
- **Phone:** owns server selection, native notification registration and display, Telecom, Drive and Android Auto. Paths below are relative to `mobile/android/app/src/main/kotlin/com/pimote/android/`. `app/MainActivity.kt` opens the last selected HTTPS server on a cold launcher start. `app/TrustedBrowser.kt` checks the origin with the browser before launching it. If verification fails, stay in native UI and offer an explicit **Open in browser** action.
- **Notifications:** `notifications/NotificationTray.kt` resolves a tap against a displayed alert and the original saved connection, then builds the same browser URL as `client/src/sw.ts`. It never takes a target URL from an exported intent. Browser and native alerts are independent: disable duplicate subscriptions on the same device. Native alerts no longer get focus or read updates from web documents. They can appear while reading, and reconciliation can lag until a native sync.
- **Profiles:** a Pimote username selects server state, not a credential. Browser storage is shared by origin. Selecting a saved native profile does not switch the browser’s profile or clear browser data. Choose matching profiles for web and native access. The watch checks the synced profile and the live decision before acting on **Open on watch**.

The [original plan](../plans/android-host.md) and implementation `daedba35` used WebView. Google [disallows embedded OAuth user agents](https://developers.google.com/identity/protocols/oauth2/policies), and Android does not share system browser cookies with WebView. The old APK also rejected otherwise compatible web bundles without a host marker and handshake. Neither mechanism is required by the TWA.

## Website verification

Each origin must expose `/.well-known/assetlinks.json` over HTTPS, with JSON content type and no login or redirects. The release target is a static file shipped alongside the PWA manifest, not a login endpoint or proxy-specific implementation. **Release signing and the production association are deferred.** The [local debug tool](../../mobile/android/tools/android-debug-assetlinks) generates a matching statement in ignored build output for test sites only. Never publish the debug association with the PWA.

The [isolated probe](../../mobile/android/twa-spike/README.md) on a Pixel 8 with Android 17 and Chrome 159 opened two previously unknown origins without a toolbar. Chrome rejected a third origin without a matching association. In a simulated HTTP 302 round trip the toolbar appeared at the external provider and disappeared automatically on return. Chrome can show a separate “Running in Chrome” disclosure.

An isolated build of the phone app also opened a verified test page, returned to **Servers** with Android Back and opened native **Calls**. The test site had no Pimote socket or voice backend. This did not test a real login or place a call. The installed phone and watch APKs were not upgraded during this check.

## Native authorization and sync

[DR-098](../decisions/DR-098-transparent-access-and-native-authorization.md) keeps authentication with the deployment. Neither the PWA nor the Pimote server participates in proxy authorization. If a VPN or trusted network admits HTTP and WebSocket requests, use them as-is. A cookie-only proxy can support the entire browser experience without admitting independent native clients.

- The shared Android client’s `auth/ManagedOAuth.kt` implements discovery, dynamic registration, authorization code with PKCE, encrypted grants, expiry and serialized refresh. The phone uses an Android Auth Tab and the watch uses RemoteAuthClient on the paired phone. Each authorization has a separate code and grant. Browser SSO can reduce user prompts but is not required.
- `net/PhoneAccess.kt` and `net/AccessAuthInterceptor.kt` scope native access to the saved connection and approved TLS destinations. Speechmux on a separate origin needs explicit trust. Check it belongs to the same Access application. Upgrades discard obsolete service credentials and require OAuth for those profiles.
- `app/WatchSelection.kt` publishes the selected origin, profile, access mode, opaque connection ID and IDs eligible to retain grants. `wear/.../PhoneLink.kt` and `PhoneSelection.kt` reconcile the last synced selection and grants. No service tokens, OAuth grants or cookies are copied. The current watch app uses the phone application ID with the original Kotlin namespace. See [setup and migration](../../mobile/android/README.md#wear-os).
- Verify the proxy’s [Managed OAuth settings](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) independently of Digital Asset Links. The native callback list is in the [Android setup guide](../../mobile/android/README.md#sign-in-for-calls-alerts-and-wear-os). Both the edge and any tunnel-side validator must allow the public association file without a token.

## Hardware checks

Verify real browser sign-in and return to the original page, then independently test the phone and watch grants, refresh, expiry and sign-out. Switch from A to B during a call: the ongoing call must stay on A, subsequent Drive calls must use B, and a stale A action must not affect B. Switch back and verify grant reuse. Check watch counts, locked-phone delivery, exact watch handoff, voice signaling and parked car audio. Receiving an already-registered push does not require a live Pimote socket.
