# DR-098: Keep transparent access the default; support standard authorization when required

## Status

Accepted

## Context

Supersedes DR-017 (Native Android client delegates auth to the network layer), last revision before deletion: `2d0a431f51c1efb248dbfe4776417224b490b4cd`.

A VPN or trusted network can admit every client without app involvement. An interactive proxy can instead admit only the browser that signed in. Android does not expose the system browser’s cookies to WebView or native HTTP clients. Moving login into WebView to get at the cookies broke the phone sign-in experience and conflicts with [Google’s OAuth policy](https://developers.google.com/identity/protocols/oauth2/policies).

Android Auto must be able to fetch the directory and start a call without opening a web page. Push registration and renewal also need authenticated requests, even though receiving an already-registered push does not. Requiring network-level access for all native work excludes deployments that can authorize an app through the system browser.

## Decision

Keep ordinary HTTPS and WebSocket connections as the default. If the deployment already admits them, require no authorization configuration or login in Pimote. The deployment still authenticates users and decides what to admit.

Only native clients may need to understand the deployment’s authorization protocol. The PWA continues to use ordinary browser networking. The Pimote server stays unaware of the proxy: no provider discovery, login callbacks, token validation or session exchange in Pimote. The proxy admits requests before they reach the server.

When native clients need credentials, handle authorization per saved connection in Android’s networking code. Start with [OAuth 2.0 authorization code with PKCE](https://www.rfc-editor.org/rfc/rfc8252) using the system browser for interactive sign-in. Keep credential storage, refresh and attachment to approved destinations out of calls, Auto, push and the web client. Add other methods when concrete deployments need them, not a separate login implementation for every proxy brand.

## Consequences

- Native OAuth support requires a deployment that authorizes the client and accepts its tokens on the required requests, including WebSocket upgrades. A proxy offering browser login alone does not qualify, whether the user signs in with a passkey or a password.
- Android takes on credential lifecycle and reauthorization. A browser-only deployment can still serve the PWA; issuing credentials inside Pimote would not get native requests past an upstream proxy.
- The phone opens the web client in a Trusted Web Activity, which reuses the browser’s sign-in and storage without a native bridge or a handshake with the web bundle. Native grants do not sign the browser in. Keeping the two paths separate lets the APK and server upgrade independently.
