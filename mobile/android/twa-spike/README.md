# Runtime origin verification on Android

**Result: one APK opened two origins chosen after build without a browser toolbar.** Tested on a Pixel 8, Android 17, Chrome 159.0.8154.58, AndroidX Browser 1.9.0. This is a standalone Gradle project, not a dependency of the phone or watch app. Its manifest contains no hosts, App Links intent filters or `asset_statements`. The activity requires the shell's DUMP permission to launch.

Three temporary HTTPS origins were allocated after signing the APK. A and B served identical Digital Asset Links statements for the probe. C served an empty JSON array. The pages had no web manifest or service worker.

| Test                 | Observed                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------- |
| Launch A directly    | Chrome requested the association file. Its Activity and the probe shared an Android task. |
| Check B, then launch | Chrome returned true. No toolbar.                                                         |
| Check C              | Chrome returned false. The probe stayed on its native screen without launching C.         |
| Launch C directly    | Chrome displayed the URL and close button.                                                |
| Recheck and reopen A | Chrome returned true. No toolbar. A received its earlier test cookie.                     |

The toolbar also appeared on C after leaving A. Even with the URL visible, C reported CSS `display-mode: standalone`. Check the actual browser UI, not just the display mode, callback or activity class. Chrome fetched the association file again on verified launches. A successful preflight is not a guarantee about later navigation or a second verification.

## External sign-in round trip

**Passed on the same Pixel and Chrome version.** The toolbar may appear on an external sign-in page but must disappear automatically on return. Two new HTTPS origins simulated an expired session. The verified site showed no toolbar, though Chrome briefly displayed a “Running in Chrome” disclosure. A top-level HTTP 302 to an unverified provider showed the URL bar. A second HTTP 302 back to a different path on the original verified origin removed it. The same Chrome Activity and task stayed in front for all three screens. No app relaunch or manual dismissal was needed.

To repeat, let the verified page navigate to `/expired` and have that endpoint redirect to the unverified provider’s `/login`. From there navigate to its `/continue` endpoint, which redirects back to the verified site’s `/return`. Pause on each page long enough to inspect the toolbar. This tests same-tab navigation, not an actual identity provider, a popup or a handoff to another app.

## Repeat

From the repository root, with a paired test phone selected via `ANDROID_SERIAL`:

```sh
make android-gradle ARGS="-p twa-spike assembleDebug"
apk=twa-spike/build/outputs/apk/debug/twa-spike-debug.apk
adb install "mobile/android/$apk"
mobile/android/tools/run-container --no-cache-prep -- \
  /opt/android-sdk/build-tools/36.0.0/apksigner verify --print-certs "$apk"
```

Use disposable sites, not production domains. Serve a distinct, visibly labelled HTML page at each root. On A, include a link to C. On A and B serve the following JSON at `/.well-known/assetlinks.json` with the probe signer's SHA-256 digest in colon-separated hex. On C serve `[]`. All three files should return HTTPS 200, `application/json`, without redirects or login.

```json
[
  {
    "relation": ["delegate_permission/common.handle_all_urls"],
    "target": {
      "namespace": "android_app",
      "package_name": "com.pimote.twaspike",
      "sha256_cert_fingerprints": ["REPLACE_WITH_PROBE_CERTIFICATE_FINGERPRINT"]
    }
  }
]
```

Launch one at a time. Set `origin` to the HTTPS origin **without a trailing slash**. The flags reset the probe task between attempts. Add `--ez direct true` to the start command to skip the probe's preflight, not Chrome's own verification.

```sh
adb shell am start -f 0x10008000 -n com.pimote.twaspike/.ProbeActivity -d "$origin"
adb logcat -d -s TwaProbe:I
adb shell dumpsys activity activities | grep -E 'ProbeActivity|CustomTabActivity'
```

Check the toolbar on each page, including after following the link to C. Remove the test sites and run `adb uninstall com.pimote.twaspike` when done.

This checks Chrome's TWA launch, not Android App Links dispatch, other browsers, real proxy sign-in, native messaging or isolation of two profiles on the same origin. The probe's debug association must not ship with Pimote.
