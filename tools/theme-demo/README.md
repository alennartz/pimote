# Theme demo

The theme demo is a standalone visual review page. It does not ship in the PWA.

Run it from the repository root:

```sh
npm run theme-demo
```

Open <http://localhost:4173> in a browser. Pass a port as the second argument:

```sh
npm run theme-demo -- 4174
```

The server loads the current built-in definitions from `server/src/builtin-themes.ts`, resolves them through the real `ThemeCatalog`, and reads the current client mapping from `client/src/lib/highlight-theme.css`. It does not copy color values into the demo. Restart the server after source edits.

The page mirrors the current consumer contracts from the button, status bar, conversation rail, context menu, message callout, markdown link, CodeMirror editor, edit diff, Bash output, and extension status components. It includes their UI surfaces, hover states, status states, editor syntax, selection, search markers, matching brackets, diffs, terminal output, and the current audit findings for the selected theme.

A TypeScript module and a Markdown document render below the editor sample. `snippets.ts` writes both through the Lezer parsers and the client's tag-to-scope table, so heading levels, prose marks, and emphasis appear as the editor paints them rather than as a hand-written approximation.

## Persistent app

The demo runs on the host as the systemd user service `pimote-theme-demo.service` on port 4173 and is registered as a durable Pimote App at <https://theme-demo.pimote.link> (behind Cloudflare Access). It survives reboots and stays available between sessions, so a browser review never needs a static snapshot publish.

Manage the service:

```sh
systemctl --user status pimote-theme-demo
systemctl --user restart pimote-theme-demo
journalctl --user -u pimote-theme-demo -f
```

The unit lives in `~/.config/systemd/user/pimote-theme-demo.service` and runs `tsx watch tools/theme-demo/server.ts` from the repository root. The watcher reloads the server when imported sources change, so edits to `server/src`, `client/src`, or `tools/theme-demo` go live without a restart. The page polls `themes.json` every three seconds and reloads itself when the resolved payload changes, so theme edits appear without a refresh. Rebuild `shared` when shared sources change; the watcher picks up `shared/dist` after the rebuild.

To change the App registration (title, description, target), use Pimote Settings → Apps, or the `pimote_app_register` Pi tool with `overwrite: true`.
