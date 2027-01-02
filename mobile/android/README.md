# Pimote native Android clients

The phone app opens Pimote in your browser, handles notifications and calls, and selects one server and profile for Drive, Android Auto and the [Wear OS companion](#wear-os).
See the [codemap](../../codemap.md) for the module layout.
Only conversations with voice support appear in the call pickers and Assistant shortcuts. Starting a new conversation by phone requires a code workspace and a default harness that supports voice. Agent chats can receive calls when they advertise voice support. Team boards and remote conversations are not callable.

## Play and development installs

Use **Pimote** from the Play internal testing track for daily use and real-car testing. **Pimote Dev** has a purple terminal icon and a separate package (`com.pimote.android.debug`). You can install and remove it over ADB without replacing the Play app (`com.pimote.android`). Phone commands don't install a watch app.

```bash
make android-install    # build and install or update Pimote Dev
make android-run        # build, install and open Pimote Dev
make android-uninstall  # remove Pimote Dev and its data for the current phone user
```

Each installation has its own saved servers, permissions and native sign-in. The browser still shares cookies and storage for the same origin. Turn off Dev notifications when you don't need a second subscription.

**Switching from an older debug APK:** If it used `com.pimote.android`, note its settings, confirm the Play test is available, then uninstall that old debug app manually before installing from Play. The two signatures differ. The Dev commands never remove that package.

## Release to Play internal testing

Dispatch **Android internal testing** on `main`. The default uploads the signed phone and watch bundles to a temporary Google Play edit, validates both internal tracks, then discards the edit. It doesn't release to testers. To publish, start a fresh run with `publish=true`:

```bash
gh workflow run publish-android.yml --ref main -f publish=false
gh workflow run publish-android.yml --ref main -f publish=true
```

Check the Actions summary for the commit, tracks, version codes and bundle hashes. Each dispatch reserves a pair of codes: `1000 + 2 × workflow run number` for the phone and the next code for Wear OS. The version names stay in the module build files. Don't reset the workflow counter or reuse codes for manual uploads.

Both tracks must exist and have no unfinished releases. Avoid concurrent Console changes. If a commit times out, check both tracks in Play Console before dispatching again. Use a new dispatch, not **Re-run jobs**, for retries.

The `play-internal` environment allows only the `main` branch. It holds `ANDROID_KEYSTORE_BASE64` (single-line base64 PKCS12) and `ANDROID_KEYSTORE_PASSWORD`. When rotating the upload key, update both secrets and the upload certificate SHA-256 in `tools/sign-play`. This is not the Play app signing certificate used for Digital Asset Links. Google federation is bound to the workflow path, branch, repository, event and environment; the publisher needs only app-level read and testing release permissions.

## Build toolchain

Gradle runs inside a self-contained Docker image with JDK 17, Android SDK 36 (phone) and 37 (watch), and
build-tools 36.0.0. The host needs Docker, and `adb` for device work.

`versions.env` holds every toolchain pin. `tools/android-image` passes each pin
to the image build, and `build.Dockerfile` fails when an installed version
disagrees with its pin. The base image is pinned by OCI digest.

```bash
make android-image     # build pimote-android-builder:local, ~1.5 GB
make android-build     # assemble the debug APK
make android-test      # unit tests
make android-tooling-test  # host device selection, no Docker or phone
```

APK output: `mobile/android/app/build/outputs/apk/debug/app-debug.apk`.

Gradle and the Android debug signing key live outside the checkout:

- `pimote-android-gradle-cache` holds `GRADLE_USER_HOME`.
- `pimote-android-home` holds `HOME` and `user.home`. Android signs every debug
  APK with `user.home/.android/debug.keystore`, so this volume keeps one key
  across containers and `adb install -r` updates the app in place.

A key left by the older repo-local `HOME` seeds the volume on first use. Delete
`.docker-home/` and `.gradle-cache/` afterwards. Wipe the cache volume with
`docker volume rm pimote-android-gradle-cache`; never remove the home volume
unless your phone may lose the app signature.

```bash
make android-shell                    # interactive shell in the container
make android-gradle ARGS="<task>"     # arbitrary gradle task
make android-clean                    # gradle clean
```

## Use Pimote on the phone

The web client runs in a Trusted Web Activity (TWA) with the browser’s cookies, storage, sign-in and downloads.

1. Add the HTTPS origin (no path) and your Pimote profile. Your first server is selected automatically. Choose the same profile in the browser: the app cannot set it, and multiple entries for one origin share the browser’s site data.
2. Open **Settings → This phone**. Choose **Servers and profiles** to switch the phone, watch and Android Auto together, or to edit, remove or add connections. Removing a server does not sign you out of the browser or delete drafts there.
3. Tap **Call** in the work queue to speak with Manager, or start a voice call from an open conversation that supports voice. Approve Android calls for this site and profile, then allow Pimote to use the microphone and Nearby devices. To ask again next time, choose **Settings → This phone → Reset call permission**. Android keeps the call on its original server when you leave the page or lock the phone. The native call screen opens unless Android Auto is handling the call. If another device is on the call, tap **Move call here** to transfer it. Android Auto never takes over a call. Go back to follow the transcript, or tap the ongoing notification to return to the call.
4. Under **This phone**, turn on **Conversation alerts**. If sign-in is required, choose **Sign in** first. **Android notification settings** applies to the whole app without changing individual subscriptions. Tapping an alert opens the original server and conversation without changing the selection for the car or watch. If you get duplicates, turn off site notifications in Chrome and leave notifications enabled for the native app. The phone suppresses alerts for the chat you’re viewing while it’s connected. Other conversations can still notify you. Resolved alerts clear through the verified browser connection, silent pushes or a background check while alerts are visible. Android can delay background updates.
5. If the site is offline, long-press the Pimote icon and choose **Servers** to edit a connection or open a different server. If **This phone** is missing, check site verification, the APK and the browser (Chrome 115+). If the app cannot reach Android, it won’t start a browser call. Opening the site directly in a browser still supports browser calling.

**Share photos and files:** Open your selected server in Pimote at least once. Then select one or more files in Photos, Files, or another app and choose **Share → Pimote**. If you have multiple servers, select the server you want in Pimote before sharing. Pimote opens the workspace tree. Choose a conversation to attach the files to its draft, then review them in the composer before sending.

**Appearance:** Save a [theme](../../docs/shipped/themes.md) in the web client under **Settings → User → Appearance**. The phone and watch follow the selected server and profile, including custom themes. Each keeps its last palette offline. The watch adjusts contrast against a black background.

**Browser verification:** The browser must support Trusted Web Activities. Each site must serve `https://<host>/.well-known/assetlinks.json` as JSON over HTTPS without login or redirects. See [Hosting Pimote behind a reverse proxy](../../docs/shipped/hosting.md) for access rules and verification checks. The browser checks the APK’s signing certificate and package when opening the site. Pimote also requires a successful check before handing shared files to the browser. An external sign-in page may show a toolbar; returning to the verified origin hides it.

For local testing only, run `mobile/android/tools/android-debug-assetlinks` after building the debug APK. It writes `mobile/android/app/build/debug-site/.well-known/assetlinks.json`. Use it only on a disposable test site. The [bundled association](../../client/static/.well-known/assetlinks.json) trusts the Play app signing certificates, not the upload key. Never publish a debug signing identity with the web client.

### Sign in for calls, alerts and Wear OS

- **Network**: if the network admits the clients already, no additional login is required. The watch needs network access too.
- **Browser sign-in**: choose this when adding a server, or tap **Sign in** under **Settings → This phone**. You can also open the site in your browser or sign out there. Opening the server in the phone app checks native access and starts browser sign-in if it can’t renew your grant. **Sign out** stops automatic sign-in, removes access on the watch and turns off phone alerts for that connection until you sign in and enable them again. It does not clear browser cookies.
- **Voice calls**: the server supplies the secure signaling URL for each call. With browser sign-in, this endpoint receives the access token, so configure it under the same authentication application as Pimote.

See [Hosting Pimote behind a reverse proxy](../../docs/shipped/hosting.md#match-the-symptom) for production callbacks and proxy requirements. Only the phone authorizes in the browser. Neither app reads browser cookies.

For native sign-in with **Pimote Dev**, allow `com.pimote.android.debug:/oauth/callback` on your test authentication application.

For device acceptance, start a direct call from a conversation, check that the native call screen opens, lock the screen and check audio in both directions. Mute through the notification’s call screen, return to the conversation, then reload. Check that mute, elapsed time and the original call persist. Hang up from the web controls and check that the notification clears. Repeat with a call from the work queue and hang up from Android.

Leave unsent text in a conversation, scroll up in the transcript and press Home. Tap the Pimote launcher icon, not Recents. The same conversation, draft and scroll position should still be there. Repeat after a WebSocket reconnect and after opening and dismissing the separate Pimote Drive shortcut. Tap a conversation alert and check that it opens its own destination instead.

Verify browser sign-in and return to the original page, then check that phone sign-in, renewal and sign-out also apply to the watch. Switch servers during a call: the call must stay on the original server, subsequent Drive calls must use the new selection, and a stale action for the first server must not affect the second. Switch back to check grant reuse. Verify watch counts, locked-phone alert delivery, exact watch handoff, voice signaling and car audio while parked. Receiving an already-registered push does not require a live Pimote connection.

## Wear OS

The paired app receives the phone selection over the Wear Data Layer, then connects directly to Pimote. Phone and watch must have the same application ID and signing certificate. Pair Play with Play, or Dev with Dev built using the same debug keystore. The Dev phone won't sync its selection to a Play watch. If you're upgrading from the old `com.pimote.wear` app, install the new app and add its Tile and complication before removing the old one.

Only for watch development, build and install **Pimote Dev** from the repository root with the **watch** connected to ADB:

```bash
make android-gradle ARGS=":wear:assembleDebug"
adb -s WATCH_SERIAL install -r mobile/android/wear/build/outputs/apk/debug/wear-debug.apk
```

To remove only the watch test app, run `adb -s WATCH_SERIAL shell pm uninstall --user current com.pimote.android.debug`.

Open **Pimote** or **Pimote Dev** on the watch. The matching phone app supplies the server and profile. If needed, choose **Settings → This phone → Sync watch**. Switching servers on the phone changes the queue and clears the old counts.

For OAuth, open Pimote on the phone and approve any sign-in prompt. The watch requests the selected account’s access token from the paired phone over the Wear Data Layer and keeps it in memory until expiry or a change of account. The phone must be reachable to get a fresh token. Refresh tokens stay on the phone.

- Add **Pimote queue** from the watch’s widget picker for separate Blocked and Done counts. The short-text complication shows their combined count and opens the queue. It refreshes from the app and Tile and requests periodic updates from Wear OS, so it can lag while idle. Icon-only slots offer a shortcut. If the picker was open during installation and Pimote is missing, use Back to close it fully and open it again. The Tile requests a refresh on entry; open the app for current work.
- The selected server’s questions and completions get a local notification on each device once the phone has access and the watch can post notifications. The phone sends a short preview and conversation reference over the Wear Data Layer and suppresses Android’s mirrored copy. No credentials are included in the notification data. If you declined the watch prompt, enable notifications for Pimote in watch settings and reopen the app.
- On the watch, tap the notification or choose **Open on watch** to work on the exact live conversation, even with the phone locked. Choose **Open on phone** for the browser instead. On the phone, tap for the browser or choose **Open on watch** with one watch connected. The phone alert clears after the watch validates the conversation. A stale or unsupported request never opens a different conversation. Downloads and other servers remain phone destinations. Ordinary Android mirroring may still show phone-only alerts.
- Replies and **Your last message** support Markdown, including checklists and tables. Each table row becomes a card with its column labels. Tap a code or diff header to expand or collapse it. Choose **Read more** to load the full message when the watch has only a preview.
- Tap a line chart to inspect a point, or tap a Pimote image to enlarge it. Maps show a list of places. Use the web client for diagrams, typeset equations, links and full-size images. The watch does not download images from external websites.
- Tap the microphone directly below the message to dictate, or use the keyboard button to type. Pimote sends the result returned by the system directly if the decision is still current. Speech recognition can finish automatically when you stop speaking.
- With one-handed gestures enabled on Pixel Watch, double pinch opens dictation when the microphone is visible and scrolls through long messages to reach it. Wear OS controls when animated hints appear. Choose answers and confirm archives by touch.
- For a Done conversation, **Park** and **Archive** sit together below **Reply**. For an idle Blocked conversation, choose **More actions → Archive conversation**. Confirm by touch to archive just that conversation, not its task. Use the PWA for unsupported dialogs.
- Choose **More actions → Conversation details** to see the workspace, Git branch, total cost and context usage. The colors follow Live overview.
- **Next** cycles through Blocked and Done conversations without changing the queue. Team boards and archived previews stay off the watch. **Park** sets the conversation aside for everyone until someone unparks it or sends a message. It does not answer a pending question.
- If the connection drops while sending, check the conversation before resending. The watch does not retry writes.

## Phone configuration

Copy the example and edit the ignored local file:

```bash
cp mobile/android/.env.example mobile/android/.env.local
chmod 600 mobile/android/.env.local
```

Every value is optional. The tooling reads the file without evaluating it, so a
stray command in the file runs nothing. Invalid values fail before Docker
builds or device changes.

`ANDROID_DEVICE` is the phone's wireless ADB **connect** address, not the host
ADB server port and not the server URL. `ANDROID_SERVER_URL` is printed before
an install as a reminder of the URL to enter in the app.

## Wireless debugging

The container never touches a device. ADB, pairing, and installs run on the
host, because the pairing key is host state.

```bash
make android-connect   # connect and verify the phone, print its serial
make android-run       # select the phone, build, install and open Pimote Dev
```

The tools resolve `ANDROID_ADB` from the environment, then from
`/mnt/c/Tools/android-sdk/platform-tools/adb.exe` in mirrored WSL, then from
`~/android/platform-tools/adb`, then from `PATH`. Choose the executable whose
ADB server already holds your pairing key. Every tool forces
`ADB_SERVER_SOCKET=tcp:127.0.0.1:5037`, so a caller-selected remote server
cannot decide which key is in use.

Selection tries `ANDROID_DEVICE` first. When the saved address fails, it uses
only mDNS wireless **connect** services and prefers TLS records over legacy
ones. One advertised host is one candidate, so a phone that offers both services
stays one candidate. Two candidates is an error: the addresses are listed and
`ANDROID_DEVICE` must choose. With no configured address, one candidate is used.

A phone on USB advertises nothing over mDNS. When discovery finds no candidate,
a single attached device is selected, so the same targets work over USB. More
than one attached device is an error.

A device that reports `connecting` or `authorizing` is polled for up to ten
seconds instead of being treated as a failure. An unauthorized device prints the
one-time pairing step:

```bash
adb pair <pairing-address> <pairing-code>
```

Pairing addresses and codes are one-time inputs. Enter them directly; do not
save them in `.env.local` or the repository. The `adb connect` port changes
each time wireless debugging restarts, and discovery reports the new address
without rewriting your configuration.

## Diagnostics

- `adb devices -l` lists host devices. In mirrored WSL this is the Windows ADB
  server.
- `adb server-status` reports the server version and whether mDNS is enabled.
  Wireless discovery needs `mdns_enabled: true`.
- `adb mdns services` lists advertised connect and pairing services.
- `make android-tooling-test` checks selection without a phone or Docker.
- Keep the ADB daemon on loopback. Never expose port 5037 on the LAN.

## Android Auto

**Try it while parked.** Install the APK and run the matching server with [voice mode](../../README.md#voice-mode) enabled. On the phone, select a server under **Settings → This phone → Servers and profiles**. Grant Microphone and Nearby devices access.

### Start on the phone

Open **Settings → This phone → Drive**. Tap **Call Work queue** to call Manager hands-free about your work queue. For a direct call, choose an open conversation to resume or choose **New conversation** and pick a workspace. Check the destination name and full workspace path, then tap **Call** with that destination's name. This works with or without Android Auto. Opening Drive or connecting a car doesn't start a call.

The optional **Pimote Drive** launcher shortcut opens the same picker. Enable it under **Drive**. If your assistant supports launching phone apps, “Hey Google, open Pimote Drive” opens the picker without placing a call. Pimote’s Assistant call App Actions don’t require access to system Contacts.

Ask Manager “What needs my attention?” or “Which conversations are waiting for me?” In a direct call, try “Give me a quick recap”, then “Run the tests and tell me what failed.” Voice requests can edit files or interrupt running work. Say **“Pimote, hang up”** or **“end the call”** by itself to disconnect without closing the conversation. Older servers don't understand spoken hangup; the end-call control still works.

### Start by voice in the car

Tap **Call Work queue** at the top of **Pimote** to manage your work queue. Below it, local conversations appear in the same order as the web app: Done, Blocked, then New, oldest first within each group. Team boards, remote conversations and text-only chats stay off the list, as do active, archived and parked conversations. Tap a row to call that conversation. After hanging up, choose the next conversation for a separate call. To reach a destination outside the queue, use the search microphone or type while parked. The host controls voice input and how many rows are visible.

| Say in car search  | Result                                                                                     |
| ------------------ | ------------------------------------------------------------------------------------------ |
| “Call Work queue”  | Ask Manager to monitor your work queue during the call.                                    |
| “Resume”           | Call the selected conversation.                                                            |
| “Resume login fix” | Call the matching open conversation by name or workspace.                                  |
| “New in song bird” | Start a conversation in `song-bird`. **New conversation** lists favorite workspaces first. |
| “Call Manager”     | Call Manager directly without starting queue monitoring.                                   |
| “Redial”           | Return to the last direct drive call on this server and profile.                           |

Only a submitted command with one exact match dials. A bare name or partial match filters the list, including destinations beyond the initial row limit. For duplicate workspace names include the parent (“new in work cloud”). Tapping a row also calls it. A working conversation requires a second confirmation: **interrupt** stops the current task to start voice mode. A call held by another client won't be taken over.

Android Auto normally replaces the app with its system call screen. Use the car's mute, hold, audio route and end-call controls where supported. Muting stops voice commands too. An active car call doesn't open a full-screen phone activity.

### If the launcher is missing

Google's [real-vehicle rules](https://developer.android.com/training/cars/testing#real-vehicles) exclude Car App Library apps from Android Auto's **Unknown sources** exception. A debug APK installed by ADB can work on the phone without showing up in the car. For the car launcher, install Pimote from the Play internal testing track. Use Pimote Dev with the Desktop Head Unit. [Calling support](https://developer.android.com/training/cars/communication/calling) is in beta. Internal App Sharing re-signs APKs; save your settings before replacing a differently signed install.

### Test the phone and projected UI

`make android-test` exercises phone Drive choices with Compose and Robolectric, the packaged manifest and launcher, car service startup and search callbacks with AndroidX's test host, and the call lifecycle with fake Telecom and media endpoints. These tests don't cover physical microphone routing or Assistant fulfillment on a real device.

For an [Android Auto Desktop Head Unit](https://developer.android.com/training/cars/testing/dhu) run, install the debug APK on a phone, enable Android Auto developer mode and **Start head unit server** on the phone. With USB debugging enabled and a single phone attached:

```bash
adb forward tcp:5277 tcp:5277
"$ANDROID_HOME/extras/google/auto/desktop-head-unit"
adb forward --remove tcp:5277
```

Open Pimote from a cold process. Check both “resume” and “new in …”, speak over a reply, mute and unmute, hang up by voice, and redial. Verify the phone mic indicator clears and a second call has two-way audio. Check Bluetooth handoff, steering-wheel controls and the return to other audio on a real vehicle while parked.
