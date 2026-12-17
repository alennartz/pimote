# Android sign-in and client independence

## Current architecture

The phone opens the ordinary PWA in a [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity) (TWA). Android Back walks browser history, then returns to the native **Servers** screen in the same task. Each server has **Open** for the web client and **Calls** for native Telecom calls. The driving default, active call and alert subscriptions remain independent of the phone selection.

- **Browser:** owns sign-in, cookies, passkeys, storage, HTTP, WebSockets, downloads and browser voice. No WebView, JavaScript bridge, document marker or startup handshake. Reports, login pages and the web client have no privileged native channel. Use the browser’s file picker for attachments; the APK no longer accepts Android image shares into a web composer.
- **Phone:** owns server selection, native notification registration and display, Telecom, Drive and Android Auto. Paths below are relative to `mobile/android/app/src/main/kotlin/com/pimote/android/`. `app/MainActivity.kt` opens the last selected HTTPS server on a cold launcher start. `app/TrustedBrowser.kt` checks the origin with the browser before launching it. If verification fails, stay in native UI and offer an explicit **Open in browser** action.
- **Notifications:** `notifications/NotificationTray.kt` resolves a tap against a displayed alert and the original saved connection, then builds the same browser URL as `client/src/sw.ts`. It never takes a target URL from an exported intent. Browser and native alerts are independent: disable duplicate subscriptions on the same device. Native alerts no longer get focus or read updates from web documents. They can appear while reading, and reconciliation can lag until a native sync.
- **Profiles:** a Pimote username selects server state, not a credential. Browser storage is shared by origin. Selecting a saved native profile does not switch the browser’s profile or clear browser data. Choose matching profiles for web and native access. The watch checks its own profile and the live decision before acting on **Open on watch**.

The [original plan](../plans/android-host.md) and implementation `daedba35` used WebView. Google [disallows embedded OAuth user agents](https://developers.google.com/identity/protocols/oauth2/policies), and Android does not share system browser cookies with WebView. The old APK also rejected otherwise compatible web bundles without a host marker and handshake. Neither mechanism is required by the TWA.

## Website verification

Each origin must expose `/.well-known/assetlinks.json` over HTTPS, with JSON content type and no login or redirects. The release target is a static file shipped alongside the PWA manifest, not a login endpoint or proxy-specific implementation. **Release signing and the production association are deferred.** The [local debug tool](../../mobile/android/tools/android-debug-assetlinks) generates a matching statement in ignored build output for test sites only. Never publish the debug association with the PWA.

The [isolated probe](../../mobile/android/twa-spike/README.md) on a Pixel 8 with Android 17 and Chrome 159 opened two previously unknown origins without a toolbar. Chrome rejected a third origin without a matching association. In a simulated HTTP 302 round trip the toolbar appeared at the external provider and disappeared automatically on return. Chrome can show a separate “Running in Chrome” disclosure.

An isolated build of the phone app also opened a verified test page, returned to **Servers** with Android Back and opened native **Calls**. The test site had no Pimote socket or voice backend. This did not test a real login or place a call. The installed phone and watch APKs were not upgraded during this check.

## Native authorization still to implement on the phone

[DR-098](../decisions/DR-098-transparent-access-and-native-authorization.md) keeps authentication with the deployment. Neither the PWA nor the Pimote server participates in proxy authorization. If a VPN or trusted network already admits ordinary HTTPS and WebSocket requests, use them as-is. A cookie-only proxy can support the entire browser experience without admitting independent native clients.

The phone’s `net/AccessAuthInterceptor.kt` currently supports direct access and optional Cloudflare service credentials. Wear’s `auth/WearAuth.kt` already uses [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) with discovery, dynamic registration, authorization code + PKCE, encrypted grants and refresh. The phone needs its own callback and grants per saved connection. Use the system browser for interactive sign-in. Browser SSO might avoid a second prompt, but the browser session and native grant have separate lifetimes. Never copy browser cookies or redeem the same code twice.

Verify against a real deployment:

1. Check interactive sign-in, consent and return to the original route in the same browser. Verify the native grant independently, including refresh, expiry, revocation and sign-out.
2. Exercise profile discovery, `/api/vapid-key`, `/ws` registration and renewal, Android Auto directory access, calls and speechmux signaling with the browser closed. Only send credentials to approved destinations. If Pimote and speechmux use different domains, confirm they belong to the same Access application before relying on token reuse.
3. Check locked-phone delivery, exact watch handoff, native call controls and real car audio on hardware. Receiving an already-registered push does not require a live Pimote socket.
