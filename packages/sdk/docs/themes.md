# Theme files for extensions

For the token names, mandatory tokens, and fallback graph, read `shared/src/themes.ts` and `shared/src/design-tokens.ts` in the `@pimote/pimote` package hosting your extension. That package also ships their runtime artifacts in `shared/dist/`. The SDK package does not include them.

The latest source is available on GitHub: [`themes.ts`](https://github.com/alennartz/pimote/blob/main/shared/src/themes.ts) and [`design-tokens.ts`](https://github.com/alennartz/pimote/blob/main/shared/src/design-tokens.ts). The `main` branch can differ from your installed version.

A process-global Pimote extension can register a read-only theme file:

```ts
import type { PimoteExtension } from '@pimote/sdk/pimote';

const extension: PimoteExtension = (context) => {
  context.themes.registerFile('./themes/night.json');
};

export default extension;
```

`registerFile` accepts a non-empty path. A leading `~` resolves from the home directory. Relative paths resolve from the extension entry module. Pimote reads the file as JSON and does not edit it. Register files while the factory runs. A registration after the factory returns is ignored. Reload creates a fresh registry and drops old registrations.

## File shape

The file has `version: 1` and a `themes` array. Each theme has an `id` in `publisher/theme-name` form, a `name`, a `colorScheme` (`light` or `dark`), and `ui`, `editor.surface`, `editor.syntax`, and `editor.terminal` maps.

This file extends a built-in theme and overrides one color:

```json
{
  "version": 1,
  "themes": [
    {
      "id": "example/night",
      "name": "Example Night",
      "colorScheme": "dark",
      "extends": "pimote/dark",
      "palette": { "accent": "#bd93f9" },
      "ui": { "primary": { "palette": "accent" } },
      "editor": { "surface": {}, "syntax": {}, "terminal": {} }
    }
  ]
}
```

A `palette` maps names to CSS Color 4 literals. Values can be literals or `{ "palette": "name" }` references. A theme can inherit from another available theme with `extends`. Without a base, it must state every mandatory token. Other omitted tokens follow the fallback graph.

The `editor.syntax` map uses TextMate scopes. Child scopes are optional and fall back through their parents. The editor renders scopes through CodeMirror tags or Highlight.js classes. Retired flat role names still map to their nearest scopes, such as `function` to `entity.name.function`.

For catalog precedence, validation, defaults, and theme tools, read `docs/shipped/themes.md` in the same Pimote package. The [online guide](https://github.com/alennartz/pimote/blob/main/docs/shipped/themes.md) describes the latest `main` branch.
