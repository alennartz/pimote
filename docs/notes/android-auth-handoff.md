# Android sign-in and client independence

## Where things stand

The goal is one Pimote phone app for multiple self-hosted servers, with the existing web UI, native notifications, watch handoff, Telecom calls and Android Auto. **The deployment authenticates users and controls access.** The PWA uses ordinary browser networking. Android no longer targets transparent native access through every browser-compatible proxy.

## Compatibility decision

[DR-098](../decisions/DR-098-transparent-access-and-native-authorization.md) sets the target for Android, not a description of what the installed APKs support:

- If ordinary HTTPS and WebSocket requests work, use them directly. An OS-level VPN or trusted network needs no special handling in Pimote.
- Otherwise, start with OAuth 2.0 authorization code with PKCE in the system browser. Handle credentials per saved connection, outside individual features. Add other authorization methods as real deployments require them.
- A passkey can be part of browser sign-in. A proxy that only issues browser cookies, such as a simple Caddy passkey setup, still works for the PWA but does not by itself authorize native clients.

Only native clients become proxy-aware. Neither the PWA nor the Pimote server participates in proxy authorization. Do not add a Pimote login callback or token exchange to bridge the browser and native sessions.

The phone app and server should be independently upgradable. A shared protocol is expected; requiring a server deployment just to recognize an Android shell is not. The web client should not branch on Android to implement `fetch` or WebSockets. Device capabilities such as starting a native call are a separate concern from transport.

## Current implementation

- Branch `wear-os`, implementation `daedba35`, codemap `b6ef9afc`. Not merged into `main`. The [original plan](../plans/android-host.md) predates the sign-in failure and these constraints.
- Both debug APKs were installed in place on a Pixel 8 and Pixel Watch 5. The phone upgraded Pimote Calls to Pimote (`com.pimote.android`); the watch remains `com.pimote.wear`. No server deployment or proxy change was made.
- The phone loads the selected server’s Svelte bundle in Android System WebView. Each saved server/profile has separate web storage. The phone selection, driving default, active call and notification subscriptions are independent. The session’s call button invokes Telecom with the transcript still visible. The phone posts native alerts with an **Open on watch** action; the watch fetches and checks the live decision itself.
- Both APKs and the production web client built. 280 Android tests and 2,426 web tests passed. A Chrome smoke test simulated the native bridge and server. It did **not** exercise real sign-in. Locked-phone push delivery, watch launch, calls and car audio have not been verified end to end on these devices.

## What’s wrong

**Two independent blockers:**

1. **Sign-in runs inside the wrong browser.** On the Pixel, ADB confirmed Google sign-in inside the app’s isolated login WebView. The user reported broken passkey/password-manager behavior, trouble receiving a device prompt and a hang after entering a code. The precise cause of the hang is unconfirmed. [Google disallows embedded OAuth user agents](https://developers.google.com/identity/protocols/oauth2/policies). The user wants the system browser for interactive sign-in.
2. **The APK rejects older web bundles.** `host/HostedNetwork.kt` requires a literal `pimote-host` meta tag from `client/src/app.html`. The local running `0.18.0-rc.8` installation lacks it. Even successful authentication against that build would hit the incompatibility screen. This is an HTML/bridge dependency, not a new backend protocol requirement. The shell also expects a `ready` handshake, so deleting the tag check alone is insufficient.

There are three separate authentication paths. Phone paths below are relative to `mobile/android/app/src/main/kotlin/com/pimote/android/`:

- `host/WebLogin.kt` copies only `CF_Authorization` into the client WebView profile on **Continue**. `HostedNetwork.kt` separately fetches documents and assets with OkHttp using that profile’s cookies. WebView handles its own sockets. This assumes a specific cookie, not an arbitrary proxy login.
- `net/AccessAuthInterceptor.kt` attaches optional Cloudflare service credentials to native requests for calls, profile discovery and push registration. A successful web login does not authenticate those requests. A Pimote username selects server state; it is not a credential.
- Wear’s `auth/WearAuth.kt` uses Cloudflare Managed OAuth with PKCE, phone-browser authorization, encrypted grants and refresh. It is a working precedent for browser-mediated login, not a provider-independent solution.

The phone bridge (`host/HostBridge.kt`, `client/src/lib/host/`) is document-scoped. Agent-authored reports under `/s/` can share the server origin. Any replacement must keep those pages, external pages and login pages from invoking privileged native actions. Origin alone does not distinguish them.

## Browser-owned sessions: Pixel verification result

[The TWA probe](../../mobile/android/twa-spike/README.md) opened two previously unknown HTTPS origins without a toolbar on the same Pixel 8 with the same APK. No hostnames were compiled in. A third origin without a matching statement failed Chrome’s relationship check. Launching it anyway showed a toolbar, as did navigating to it from a verified origin.

For a TWA deployment, ship the official package and release certificate association at `/.well-known/assetlinks.json` alongside Pimote’s existing static assets. The operator only needs to let that exact path through the proxy without authentication or redirects, not author or host a separate file. Older installations without the file cannot verify by default. This is static site metadata, not a login protocol.

Check the relationship before launch and keep an unverified server in native setup rather than silently falling back to a tab. Chrome still controls the toolbar after launch. It may appear during external sign-in but must disappear automatically on return to Pimote. A simulated HTTP 302 round trip on the Pixel passed: the bar appeared only at the external provider and disappeared on return in the same Activity. Chrome can briefly show a separate “Running in Chrome” disclosure. Real sign-in, profile isolation on one origin and privileged messaging remain unverified.

## Potential directions and known limits

- **Let the system browser own the web session.** A [Trusted Web Activity](https://developer.chrome.com/docs/android/trusted-web-activity) renders the web app in the actual browser, with its normal cookies, passkeys and WebSockets. [Full-screen trust requires verification per origin](https://developer.chrome.com/docs/android/trusted-web-activity/multi-origin/), including a reachable `/.well-known/assetlinks.json`. A regular Custom Tab retains browser UI. [Messaging](https://developer.chrome.com/docs/android/post-message-twa) differs from document-start injection. Neither gives native background clients the browser’s cookies.
- **Keep WebView, hand off a session.** [Auth Tab](https://developer.chrome.com/docs/android/custom-tabs/guide-auth-tab) returns a callback, not the system cookie jar. [Auth0 supports a one-time session transfer](https://auth0.com/docs/authenticate/single-sign-on/native-to-web/configure-implement-native-to-web); no universal equivalent was found. [Cloudflare Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/) issues opaque tokens, not browser JWTs. [Cloudflared’s CLI](https://developers.cloudflare.com/cloudflare-one/tutorials/cli/) obtains an application token, but Android session transfer is unproven and [binding cookies](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/#binding-cookie) can prevent reuse. Both are provider-specific.
- **Move authentication below the clients.** A trusted network, VPN or [device-authenticated proxy](https://developers.cloudflare.com/cloudflare-one/team-and-resources/devices/cloudflare-one-client/configure/client-sessions/) can admit web and native traffic without app-specific credentials. This fits some deployments, not every interactive proxy.
- **Keep transport workarounds outside the PWA.** [WebView header interceptors exclude WebSockets](https://developer.android.com/reference/androidx/webkit/HeaderInterceptor). A [forward proxy tunnels TLS](https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md); it cannot simply add headers. A local reverse proxy changes the origin and [exposes a listener to other apps](https://developer.android.com/training/articles/security-tips). An injected WebSocket replacement moves compatibility work into the APK. Neither solves arbitrary authentication by itself.

## What remains open

**Can a browser-owned session meet the phone’s requirements, or do we need to establish a WebView session?** Prove native access and web access separately. A native OAuth token accepted on HTTP requests and WebSocket upgrades does not automatically authorize WebView navigation, fetches or sockets. Verify those against a real deployment without relying on exported browser cookies or modifying the PWA’s transport. The older-bundle handshake is a separate compatibility issue.

With the browser closed, Android Auto still needs the driving profile’s directory and call signaling. Push registration and renewal need authenticated access; receiving an already-registered push does not require a live Pimote socket. The watch connects independently and checks the live decision itself.
