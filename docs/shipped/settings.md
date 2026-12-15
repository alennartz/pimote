# Settings and configuration

Open **Settings** and choose a page. On a phone, use Back or tap **‹ Settings** to return to the list. Use Back again or tap **Done** to close it. On desktop, use the sidebar.

- **User** changes your profile and session preferences. Preview [themes](themes.md) under **User → Appearance**.
- **Configuration** combines the server’s `config.json` and the agent directory’s `settings.json`. Search by label or JSON key. Use **Add scan root** to add a workspace directory. Choose **Default theme** from the previews to change the theme for profiles that follow the server default.
- **Instructions** edits the global `AGENTS.md`. **Other files** lists files added by configuration or extensions.
- **Browser diagnostics** shows the last error the web app caught while loading or rendering a page. If you see **500 Internal Error**, go Back, then open this page to copy the error report. Reports stay in this browser unless you share them. Review the details before sharing, or choose **Clear report** to remove it.

Choose a model or type an ID if it isn’t listed. The reset arrow removes an explicit value so the default applies again. **Edit advanced settings in JSON** opens the original files for values such as per-model overrides or packages with resource filters. The form and JSON editors share the same drafts.

**Save** writes the edited files on the current page. If one write fails, correct the error and save again. Files already saved aren’t rewritten. **Revert** restores the last saved versions on that page. Other pages keep their drafts, marked with a dot.

On desktop, open **Settings → User → Transcript** to change the maximum width of the conversation and composer. The default is 852 pixels. Turn on **Use all available space** to fill the space beside the work queue. Turn it off to return to your saved width. Phones always use the available space.

The [work queue](sessions.md#session-rotation) shows the highest-priority sessions at the bottom by default. To reverse the display for your profile, turn on **Settings → User → Work queue → Highest priority at top** and save. This doesn’t change which session comes next.

To change how long Pimote waits before switching conversations, open **Settings → User → Auto-advance**. To stay for just one reply, use **Lock here** in the work queue instead. To change what agents consider finished across the installation, edit **Settings → Configuration → Sessions → Completion criteria** (`sessionDoneCriteria`). By default, agents mark a session **Done** when they’ve completed all requested work and have no plausible follow-ups to offer, or when you tell them they’re done. Chatting, exploring ideas, or asking questions without a clear goal keeps the session open. If you ask for clarification after a session is **Done**, the agent marks it **Done** again after answering.

Set **Settings → User → Default park duration** to change how long the clock parks a session for your profile. The default is `1h`. Enter a duration from 1 minute to 365 days, such as `45m`, `1h 30m` or `2d`. Numbers alone mean minutes. This doesn't change sessions you've already parked.

Project-scoped pi settings never appear in the catalog. Use pi's own `.pi` files for those.

## Native config

The file is `$XDG_CONFIG_HOME/pimote/config.json`, which defaults to `~/.config/pimote/config.json`. `roots` is the only required field. Use `[]` to start with Manager and choose projects later.

```json
{
  "roots": ["/srv/repos"],
  "managerRoot": "/srv/pimote/manager",
  "port": 3000
}
```

| Field                                                 | Type                            | Default                          | Effect                                                                                                                           |
| ----------------------------------------------------- | ------------------------------- | -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `roots`                                               | string[]                        | required                         | Scan roots for workspace discovery.                                                                                              |
| `managerRoot`                                         | string                          | `$XDG_STATE_HOME/pimote/manager` | Working directory of the manager session. A leading `~` expands.                                                                 |
| `port`                                                | number                          | `3000`                           | HTTP listen port.                                                                                                                |
| `appName`                                             | string                          | `Pimote`                         | Display name for the browser tab, installed PWA and [shared origins](federation.md#server-names-and-local-aliases).              |
| `defaultTheme`                                        | string                          | `pimote/dark`                    | Theme used by profiles that do not save an override. Applies after a native config save.                                         |
| `idleTimeout`                                         | number                          | `1800000`                        | Milliseconds before the reaper closes an idle session.                                                                           |
| `bufferSize`                                          | number                          | `1000`                           | Events retained per session replay buffer.                                                                                       |
| `defaultInterpreterModel`                             | string or `{provider, modelId}` | automatic                        | Voice interpreter model; the slug form accepts a `:level` thinking suffix. Empty or unset leaves the session model to pi.        |
| `sessionDoneCriteria`                                 | nonempty string                 | see criteria above               | Replaces the session completion criteria in the root agent’s system prompt. Does not bypass archive checks.                      |
| `recapModel`                                          | string or `{provider, modelId}` | current session model            | Pi model reference for recaps. Add a thinking level, for example `provider/modelId:high`. Empty or unset uses the session model. |
| `voice.speechmuxSignalUrl`, `voice.speechmuxLlmWsUrl` | string                          | none                             | Voice signalling and interpreter endpoints.                                                                                      |
| `apps.publicUrlTemplate`, `apps.caddyAdminUrl`        | string                          | none                             | Wildcard App URL template and loopback Caddy admin API endpoint (`apps.caddyListen`, `apps.caddyServerName` optional).           |
| `settingsFiles`                                       | string[]                        | none                             | Extra files in the global Settings catalog.                                                                                      |
| `personaExtensions`                                   | string[]                        | none                             | Extra Pi extensions for persona and team sessions.                                                                               |
| `updateCheck`                                         | boolean                         | `true`                           | Check npm for newer releases.                                                                                                    |
| `vapidPublicKey`, `vapidPrivateKey`                   | string                          | generated at startup if missing  | Web push key pair. If either key is missing, Pimote generates both.                                                              |
| `vapidEmail`                                          | string                          | `pimote@localhost`               | Web push contact email.                                                                                                          |

To enable voice, set both `voice.speechmuxSignalUrl` and `voice.speechmuxLlmWsUrl` to endpoints on an externally managed speechmux deployment. Pimote does not start speechmux.

`defaultInterpreterModel` applies only to the [Voice Interpreter](sessions.md#voice-calls). A direct voice call keeps the session’s current model. Sessions started by the interpreter use their own workspace defaults. The former `defaultWorkerModel` setting is ignored.

### Validation

The server rejects a native config write, and leaves the file unchanged, when:

- the JSON does not parse, or is not an object;
- `roots` is not an array of strings;
- `managerRoot` is set and is not a non-empty string;
- `sessionDoneCriteria` is set and is not a string with non-whitespace text;
- `apps` is set with an invalid `publicUrlTemplate`, non-loopback `caddyAdminUrl`, invalid `caddyListen`, or invalid `caddyServerName`;
- `settingsFiles` is not an array of strings;
- `personaExtensions` is not an array of non-blank path strings.

A field with the wrong type falls back to its default. Only the cases above fail the write.

### When a change applies

Pimote watches the native config file on disk and hot-reloads valid changes from both dashboard saves and external edits. Invalid external edits are ignored with a warning, and the last valid configuration stays active.

| Field                                             | Applies                                                                                                        |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `sessionDoneCriteria`                             | When Pimote creates a session runtime.                                                                         |
| `recapModel`                                      | On the next recap request, including in open sessions.                                                         |
| `settingsFiles`, `defaultTheme`                   | At once.                                                                                                       |
| `appName`                                         | At once for federation; on the next HTML shell or manifest request for the web app.                            |
| `roots`                                           | At once; workspace discovery re-walks and broadcasts changes. Open sessions stay open.                         |
| `idleTimeout`                                     | At the next reaper check.                                                                                      |
| `updateCheck`                                     | At once; enabling checks npm and broadcasts available updates.                                                 |
| `vapidPublicKey`, `vapidPrivateKey`, `vapidEmail` | At once when both keys are present; incomplete keys keep the active keys.                                      |
| `bufferSize`                                      | Snapshotted per session (new sessions, resets, forks, and subagent hosts).                                     |
| `personaExtensions`                               | When Pimote creates a session runtime, including when it reopens, resets, or forks a session.                  |
| `defaultInterpreterModel`                         | Applies when the Voice Interpreter runtime is next created.                                                    |
| `voice`                                           | Capabilities update at once; active calls keep their URLs, new calls use updated URLs, new sessions attach it. |
| `apps`                                            | Gateway changes at once; new sessions attach or omit tools. See [Apps](apps.md#sync-and-reload-behavior).      |
| `port`, `managerRoot`                             | Only at restart.                                                                                               |

A write to a startup-only field succeeds and changes nothing until the server restarts. Restart the server after such a change.

### Persona-only Pi extensions

Add paths to `personaExtensions` in the native config:

```json
{
  "roots": ["/srv/repos"],
  "personaExtensions": ["./persona-tools/notes.ts", "~/pi-tools/report.ts"]
}
```

Use absolute paths, `~/` paths, or paths relative to the native config file's directory. Pi loads those paths as extensions for Pimote sessions whose workspace has `kind: persona` in its own `AGENTS.md`. The seeded manager root has this marker. A marker in a parent directory does not qualify.

This list does not change Pi's normal extension discovery or affect standalone Pi sessions. To keep an extension persona-only, leave it out of Pi's regular settings and auto-discovery locations.

Load only extensions you trust. They run with Pimote's permissions and can change shared state, such as the model catalog.

### Manager root placement

The manager root must not be the home directory or contain it. Pimote seeds a persona `AGENTS.md` there, and pi loads every ancestor `AGENTS.md` into a session, so a manager root above the home directory would steer every pi session on the machine.

Pimote refuses to boot in that case. A manager root inside a scan root is legal, because the listing drops its row.

## Global Settings catalog

The catalog lists the files the dashboard Settings view edits. The server builds it on every request and resolves every path, so the client never reconstructs a host path.

The server resolves files in this order, independently of their position in Settings:

1. `<agent-dir>/AGENTS.md`
2. `<agent-dir>/settings.json`
3. The native config file
4. Each `settingsFiles` entry, in array order
5. Each extension-registered file, in registration order

`<agent-dir>` is `$PI_CODING_AGENT_DIR`, or `~/.pi/agent`.

A `settingsFiles` entry resolves like this:

| Form          | Resolves from                       |
| ------------- | ----------------------------------- |
| `~/name.md`   | The home directory.                 |
| `/abs/path`   | Its own path.                       |
| `rel/name.md` | The native config file's directory. |

The catalog deduplicates by real path when a file exists, and by literal path otherwise. The first entry wins, so a later duplicate collapses into the earlier one.

Labels are the shortest trailing path suffix that keeps entries distinct. Two files with the same basename are told apart by one more path segment.

A missing file stays listed. A successful save creates it, including parent directories.

Saving writes the file atomically through a temporary file and a rename, and follows a symlink to its target. The server validates only the native config. Other catalog files are written exactly as submitted.

An `AGENTS.md` save invalidates workspace discovery and broadcasts the change.

## Extension files

A Pimote extension adds catalog files with `context.settings.registerFile(path)`. See the [SDK authoring guide](../../packages/sdk/docs/authoring.md#factory-context) for path resolution.
