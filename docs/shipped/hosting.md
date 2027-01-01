# Hosting Pimote behind a reverse proxy

Serve Pimote at the root of a dedicated HTTPS origin, such as `https://pimote.example.com`. Forward the original paths and support WebSocket upgrades on `/ws` and `/ws/browser`. Use a certificate trusted by the devices that connect. For separately hosted Apps, see [Durable Apps](apps.md).

**Pimote has no built-in login.** Anyone who can reach the unprotected server can run commands and access files. Restrict the origin port to the proxy or a trusted network. Protect the whole site by default, including WebSocket upgrades. A Pimote profile is not an access control.

## Which paths need to work without a login?

Browsers and Android can fetch installation and verification files without the user's login cookies. A working browser session doesn't prove these requests succeed. On the Pimote hostname, allow unauthenticated `GET` and `HEAD` for the paths you need:

| Path                           | Purpose                                                                | Expected response                                                                                                     |
| ------------------------------ | ---------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `/pwa/*`                       | Install the progressive web app (PWA) and load its icons.              | `/pwa/manifest.json` returns JSON; `icon-192.png`, `icon-512.png` and `badge-96.png` under `/pwa/` return PNG images. |
| `/.well-known/assetlinks.json` | Verify the site for fullscreen use, native calling and phone settings. | A JSON array containing the Play app's package and signing certificate fingerprints.                                  |

Both rules should return the requested files directly with **HTTP 200**, not a redirect, login page or browser challenge. The manifest exposes the configured app name and colors. If you prefer exact paths, allow just the manifest and the three PNGs instead of the `/pwa/` prefix.

Keep `/`, `/sw.js`, `/_app/`, `/api/`, `/ws`, `/ws/browser`, uploads, reports and downloads behind access control. Don't exempt all of `/.well-known/`. On a private network, check reachability from the phone before changing any public access rules.

### Cloudflare Access and Tunnel

Scope Access bypass rules to the installation and verification paths on the exact hostname. Keep the normal sign-in policy for everything else. If the tunnel also validates Access JWTs, add matching exceptions **before** its general authenticated route. An Access bypass alone won't work if the tunnel still expects a token. Check any additional reverse proxy or challenge rules too.

## Check the deployed site

Run these requests from a network that can reach the same hostname as the phone. Use the URL saved in the app, not the internal port. Leave redirects disabled and don't send cookies or tokens.

```sh
origin=https://pimote.example.com
for path in /pwa/manifest.json /pwa/icon-192.png /pwa/icon-512.png /pwa/badge-96.png /.well-known/assetlinks.json; do
  curl -q -sS -o /dev/null -w '%{http_code} %{content_type} ' "$origin$path" && echo "$path"
done
curl -q -fsS "$origin/.well-known/assetlinks.json"
```

- **Redirect, 401 or 403:** Check which layer requires sign-in. Compare the same request directly against the local Pimote port from the server host. If it works locally, fix the proxy rules rather than changing Pimote.
- **200 with `text/html`:** Check for a login challenge or the Pimote HTML shell. A missing file can fall back to the web client. If the local response is HTML too, check that the running installation includes the current web build. If only the external response differs, check path rewrites and cached responses.
- **404:** Check for a proxy rule blocking dot-prefixed directories, an incorrect host or a missing file. Serve the exact path, not a redirect to another hostname.
- **TLS or connection error:** Check DNS, VPN access and the certificate chain on the affected device. Don't disable certificate checks.

After changing access rules, verify that a signed-out visitor outside the trusted network still can't open Pimote or connect to its WebSockets.

## Match the symptom

**The browser opens Pimote but doesn't offer installation.** Check the manifest and icons above. In Chrome DevTools, open **Application → Manifest** for installability errors. Check that the signed-in browser can load `/sw.js` as JavaScript, not a login page. Installing the PWA doesn't require Android Asset Links.

**The Android app shows a browser toolbar on your site or can't share files.** Check `/.well-known/assetlinks.json` on each saved HTTPS origin. The bundled statement grants `delegate_permission/common.handle_all_urls` for fullscreen display and `delegate_permission/common.use_as_origin` for native calls and **Settings → This phone** to `com.pimote.android`. It includes the SHA-256 fingerprints for both Android 17+ hybrid signers and the earlier classical signer. Compare with **Play Console → App signing → App signing key**, not **Upload key**. Self-hosters using the official app don't generate keys or edit the file. Debug and Internal App Sharing builds use different certificates; use the Play testing track rather than publishing debug fingerprints. Use a browser that supports Trusted Web Activities. The browser can open the site with its toolbar visible while verification is unavailable. Sharing files from Android requires successful verification.

**The page loads but conversations won't connect.** Check that the proxy forwards authenticated WebSocket upgrades to `/ws`. If only the shared browser fails, check `/ws/browser`. Don't fix a failed upgrade by making the socket public.

**The web client works but native calls, alerts or Wear OS don't.** Website verification doesn't sign in native clients. Both devices need network access. The watch uses the phone app’s native authorization. A proxy that only accepts browser cookies can block them. For [Cloudflare Access Managed OAuth](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/managed-oauth/), enable Managed OAuth on the self-hosted application and allow this exact callback URL:

```text
com.pimote.android:/oauth/callback
```

Choose browser sign-in for the server in the phone app. Opening it checks native access and starts sign-in when needed. If you explicitly signed out, choose **Settings → Sign in**. The proxy must accept the native grant for HTTP and WebSocket upgrades. The Android app uses the voice signaling URL returned by Pimote for each call. With browser sign-in it sends the access token to that endpoint, so configure a secure WebSocket URL under the same authentication application.
