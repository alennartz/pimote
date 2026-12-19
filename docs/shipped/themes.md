# Themes

Pimote themes pair the dashboard palette with editor and terminal colors. The selected theme is stored per Pimote username. A user can follow the server default or save an override.

## Canonical implementation

The canonical token names live in [`shared/src/themes.ts`](../../shared/src/themes.ts). The mandatory tokens and fallback graph live in [`shared/src/design-tokens.ts`](../../shared/src/design-tokens.ts). The Pimote package also ships the runtime artifacts at `shared/dist/themes.js` and `shared/dist/design-tokens.js`.

## Theme files

User and extension files use one versioned JSON document:

```json
{
  "version": 1,
  "themes": [
    {
      "id": "publisher/theme-name",
      "name": "Theme Name",
      "colorScheme": "dark",
      "extends": "pimote/dark",
      "palette": { "ink": "#f8f8f2" },
      "ui": { "foreground": { "palette": "ink" } },
      "editor": { "surface": {}, "syntax": {}, "terminal": {} }
    }
  ]
}
```

This example extends a built-in theme. A standalone theme must state every mandatory token and can omit the rest. A child theme can set `extends` to any available theme and override selected values. A `palette` maps reusable names to CSS Color 4 literals. A value can be a literal or `{ "palette": "name" }`.

### Token resolution

A token is mandatory or falls back to another token. Every fallback chain ends at a mandatory token. See the [token definitions](../../shared/src/design-tokens.ts) for the complete graph. Depth counts the edges between a token and its nearest mandatory token. A theme's level is the deepest token it states, reported per namespace.

The `ui` map controls the dashboard. Use `status-connected` and `status-streaming` for success, `status-reconnecting` and `warning` for attention, `status-error` and `destructive` for errors, and `status-active` for the active accent. The `*-on-primary` roles color status icons on primary surfaces. These roles are separate from the editor's ANSI palette. Themes can reuse palette swatches across them.

The `editor.surface` map controls editor surfaces and states. The `editor.syntax` map uses TextMate scopes. Unstated child scopes fall back through their parents. The `meta` scope carries structure rather than paint. It defaults to the editor foreground. The scopes `markup.heading.1` to `.6` refine `markup.heading`, and `markup.punctuation` covers prose marks such as list bullets and link brackets.

The editor renders scopes through CodeMirror tags or Highlight.js classes. Theme files that use retired flat role names still load. Each name maps to its nearest scope, such as `function` to `entity.name.function` and `inserted` to `markup.inserted`.

The `editor.terminal` map controls the ANSI palette. Bright slots fall back to their base slots. Extended 256-color ANSI indices retain their standard mapping.

## Normalizing a theme file

A theme states only what it chooses and omits the rest, so a file that states a role and then repeats its fallback value is longer than it needs to be. The normalizer removes every statement whose removal leaves the resolved palette unchanged:

```sh
npm run theme:normalize -- ~/.config/pimote/themes.json
npm run theme:normalize -- theme.json --write
npm run theme:normalize -- theme.json --check
npm run theme:normalize -- theme.json --report
```

`--write` rewrites the file, and `--check` exits with failure when a file is not minimal. `--report` prints each theme's level per namespace, the count of stated tokens at each depth, and the roles whose fallback parent it leaves unstated. `--expand` prints every resolved token instead. The normalizer refuses to rewrite a file that has a diagnostic, and its output is stable, so a second run changes nothing.

## Sources and validation

Pimote loads built-ins, extension files in deterministic discovery order, then `$XDG_CONFIG_HOME/pimote/themes.json` (normally `~/.config/pimote/themes.json`). The first valid definition for an ID wins. Extension and user definitions cannot replace a built-in ID. Invalid entries produce diagnostics and do not block other sources. An invalid user edit leaves its last valid contribution active. Cycles, missing inheritance bases, unknown palette swatches, missing mandatory tokens, and invalid CSS colors reject only the affected theme. The runtime catalog does not enforce contrast. Run `npm run audit:themes` to check the current consumer pairings.

The ten built-ins are `pimote/light`, `pimote/dark`, `pimote/dracula`, `pimote/tokyo-night`, `pimote/nord`, `pimote/gruvbox-dark`, `pimote/solarized-light`, `pimote/catppuccin-mocha`, `pimote/catppuccin-latte`, and `pimote/everforest-medium-dark`. Their IDs use `pimote` as publisher, regardless of palette origin, in the stable `publisher/theme-name` form. Previous IDs remain accepted in native defaults, saved selections, and inheritance references.

## Manager workflows

A manager can discover `pimote_set_theme` to change a known user's saved selection. The tool rejects an unknown or ambiguous user and never creates a profile. A manager can use `pimote_theme_demo` to host every valid theme in a draft file as a static visual preview.

Audit and normalization remain package scripts. Run them from any working directory with the installed package root:

```sh
node <package-root>/server/dist/theme-audit-cli.js --file /absolute/path/themes.json --json
node <package-root>/server/dist/theme-normalize-cli.js --write --json /absolute/path/themes.json
```

The audit reports only themes from the supplied file while using built-ins as inheritance bases. Normalization writes only when the file has no diagnostics and preserves the resolved palette.

## Defaults and profiles

Set the native `defaultTheme` field in `config.json`. It defaults to `pimote/dark` and applies immediately after a native config save. A profile's `selectedThemeId` is either a theme ID or `null`; `null` follows the server default. If a saved theme is unavailable, Pimote uses the server default without changing the saved ID. If the configured default is unavailable, Pimote uses Pimote Light without changing the config.

The PWA requests the catalog over `get_theme_catalog`. Under **Settings → User → Appearance**, previews stay local until **Save** sends `set_theme`. **Cancel preview** or going back to the Settings list restores the saved selection. A saved choice applies to every connection using the same username.

The native Android phone and Wear OS apps request the active UI palette with `get_ui_theme`. They follow saved changes, not previews. Each caches the last palette per server and profile. Before the first sync the phone follows Android’s light or dark appearance; the watch uses a black background and adjusts text and accent colors for contrast.

## Extension registration

See the [extension theme guide](../../packages/sdk/docs/themes.md) to register a read-only theme file.
