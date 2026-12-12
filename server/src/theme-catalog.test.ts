import { describe, expect, it, vi } from 'vitest';
import { themeDefinition as theme, resolvedTheme } from '../../shared/test/theme-fixtures.js';
import { builtinThemeDefinitions, ThemeCatalog, defaultThemeBackground } from './theme-catalog.js';
import type { ThemeCatalogOptions } from './theme-catalog.js';
import { ThemePreferences } from './theme-preferences.js';

function catalog(overrides: Partial<ThemeCatalogOptions> = {}): ThemeCatalog {
  const fileText = JSON.stringify({ version: 1, themes: [] });
  return new ThemeCatalog({
    builtinThemes: [theme('pimote/light', 'Pimote Light'), theme('pimote/dark', 'Pimote Dark')],
    extensionFiles: [],
    userFile: '/config/pimote/themes.json',
    defaultThemeId: 'pimote/light',
    reader: { read: vi.fn(async () => fileText) },
    ...overrides,
  });
}

describe('ThemeCatalog', () => {
  it('ships all ten named built-in themes as complete, valid palettes', async () => {
    const service = catalog({ builtinThemes: builtinThemeDefinitions() });
    const snapshot = await service.load();
    expect(snapshot.themes.map((entry) => entry.id)).toEqual(
      expect.arrayContaining([
        'pimote/light',
        'pimote/dark',
        'pimote/dracula',
        'pimote/tokyo-night',
        'pimote/nord',
        'pimote/gruvbox-dark',
        'pimote/solarized-light',
        'pimote/catppuccin-mocha',
        'pimote/catppuccin-latte',
        'pimote/everforest-medium-dark',
      ]),
    );
    expect(snapshot.themes.filter((entry) => entry.source === 'builtin')).toHaveLength(10);
    const required = theme('fixture/theme');
    for (const entry of snapshot.themes) {
      expect(Object.keys(entry.ui)).toEqual(expect.arrayContaining(Object.keys(required.ui)));
      expect(Object.keys(entry.editor.surface)).toEqual(expect.arrayContaining(Object.keys(required.editor.surface)));
      expect(Object.keys(entry.editor.syntax)).toEqual(expect.arrayContaining(Object.keys(required.editor.syntax)));
      expect(Object.keys(entry.editor.terminal)).toEqual(expect.arrayContaining(Object.keys(required.editor.terminal)));
    }
  });

  it('rejects a standalone theme that omits a mandatory selected-chip status role', async () => {
    const legacyTheme = theme('alice/legacy-theme');
    delete legacyTheme.ui['status-streaming-on-primary'];
    const reader = {
      read: async (path: string) => (path === '/extensions/legacy.json' ? JSON.stringify({ version: 1, themes: [legacyTheme] }) : JSON.stringify({ version: 1, themes: [] })),
    };
    const service = catalog({ extensionFiles: ['/extensions/legacy.json'], reader });
    const snapshot = await service.load();
    const resolved = snapshot.themes.find((entry) => entry.id === legacyTheme.id);
    await service.close();

    expect(snapshot.diagnostics).toEqual([expect.objectContaining({ themeId: legacyTheme.id, message: expect.stringContaining('ui.status-streaming-on-primary') })]);
    expect(resolved).toBeUndefined();
  });

  it.each([
    ['pimote/dracula', '#50fa7b', '#ffb86c', '#ffb86c', '#ff5555', '#50fa7b'],
    ['pimote/tokyo-night', '#9ece6a', '#e0af68', '#ff9e64', '#f7768e', '#73daca'],
    ['pimote/nord', '#a3be8c', '#ebcb8b', '#ebcb8b', '#bf616a', '#a3be8c'],
    ['pimote/gruvbox-dark', '#b8bb26', '#fe8019', '#fe8019', '#fb4934', '#98971a'],
    ['pimote/solarized-light', '#859900', '#cb4b16', '#cb4b16', '#dc322f', '#859900'],
    ['pimote/catppuccin-mocha', '#a6e3a1', '#fab387', '#fab387', '#f38ba8', '#a6e3a1'],
    ['pimote/catppuccin-latte', '#40a02b', '#fe640b', '#fe640b', '#d20f39', '#40a02b'],
    ['pimote/everforest-medium-dark', '#83C092', '#DBBC7F', '#E69875', '#E67E80', '#A7C080'],
  ] as const)('uses palette-aligned semantic statuses and ANSI green for %s', async (id, success, warning, reconnecting, error, ansiGreen) => {
    const service = catalog({ builtinThemes: builtinThemeDefinitions() });
    const snapshot = await service.load();
    const theme = snapshot.themes.find((entry) => entry.id === id);
    expect(theme?.ui).toMatchObject({
      'status-connected': success,
      'status-streaming': success,
      warning,
      'status-reconnecting': reconnecting,
      destructive: error,
      'status-error': error,
    });
    expect(theme?.editor.terminal.green).toBe(ansiGreen);
  });

  it('resolves an extension theme that extends a built-in through its legacy ID', async () => {
    const child = {
      ...theme('alice/dracula-child'),
      extends: 'dracula/dracula',
      ui: {},
      editor: { surface: {}, syntax: {}, terminal: {} },
    };
    const service = catalog({
      builtinThemes: builtinThemeDefinitions(),
      extensionFiles: ['/extensions/child.json'],
      reader: { read: async (path: string) => (path === '/extensions/child.json' ? JSON.stringify({ version: 1, themes: [child] }) : JSON.stringify({ version: 1, themes: [] })) },
    });

    await expect(service.load()).resolves.toMatchObject({
      themes: expect.arrayContaining([expect.objectContaining({ id: 'alice/dracula-child', ui: expect.objectContaining({ background: '#282a36' }) })]),
    });
  });

  it('fills every child scope from its root group', async () => {
    const flat = theme('alice/flat');
    flat.editor.syntax = {
      comment: '#111111',
      keyword: '#222222',
      string: '#333333',
      constant: '#444444',
      entity: '#555555',
      markup: '#666666',
      invalid: '#777777',
      storage: '#888888',
      support: '#999999',
      variable: '#aaaaaa',
    };
    const reader = {
      read: async (path: string) => (path === '/extensions/flat.json' ? JSON.stringify({ version: 1, themes: [flat] }) : JSON.stringify({ version: 1, themes: [] })),
    };
    const snapshot = await catalog({ extensionFiles: ['/extensions/flat.json'], reader }).load();
    const resolved = snapshot.themes.find((entry) => entry.id === flat.id);

    expect(snapshot.diagnostics).toEqual([]);
    expect(resolved?.editor.syntax).toMatchObject({
      comment: '#111111',
      'comment.documentation': '#111111',
      keyword: '#222222',
      'keyword.control': '#222222',
      'string.quoted': '#333333',
      'constant.numeric': '#444444',
      'entity.name.function': '#555555',
      'variable.other.property': '#aaaaaa',
    });
    expect(resolved?.editor.syntax.meta).toBe(resolved?.editor.surface.foreground);
  });

  it('keeps a child override when a derived theme repaints its root', async () => {
    const roots = {
      comment: '#111111',
      keyword: '#222222',
      string: '#333333',
      constant: '#444444',
      entity: '#555555',
      markup: '#666666',
      invalid: '#777777',
      storage: '#888888',
      support: '#999999',
      variable: '#aaaaaa',
    };
    const base = theme('alice/parent');
    const parent = { ...base, editor: { surface: base.editor.surface, syntax: { ...roots, 'entity.name.function': '#abcdef' }, terminal: base.editor.terminal } };
    const child = { ...theme('alice/child'), extends: 'alice/parent', ui: {}, editor: { surface: {}, syntax: { entity: '#123456' }, terminal: {} } };
    const reader = {
      read: async (path: string) => (path === '/extensions/chain.json' ? JSON.stringify({ version: 1, themes: [parent, child] }) : JSON.stringify({ version: 1, themes: [] })),
    };
    const snapshot = await catalog({ extensionFiles: ['/extensions/chain.json'], reader }).load();
    const resolved = snapshot.themes.find((entry) => entry.id === child.id);

    expect(resolved?.editor.syntax['entity.name.function']).toBe('#abcdef');
    expect(resolved?.editor.syntax['entity.name.type']).toBe('#123456');
  });

  it('loads a theme file that uses the retired flat role names', async () => {
    const legacy = theme('alice/legacy-roles');
    legacy.editor.syntax = {
      comment: '#111111',
      'doc-comment': '#121212',
      name: '#131313',
      variable: '#141414',
      parameter: '#151515',
      type: '#161616',
      tag: '#171717',
      property: '#181818',
      attribute: '#191919',
      class: '#1a1a1a',
      label: '#1b1b1b',
      namespace: '#1c1c1c',
      macro: '#1d1d1d',
      constant: '#1e1e1e',
      function: '#1f1f1f',
      'built-in': '#202020',
      keyword: '#212121',
      'control-keyword': '#222222',
      'definition-keyword': '#232323',
      modifier: '#242424',
      'operator-keyword': '#252525',
      operator: '#262626',
      punctuation: '#272727',
      separator: '#282828',
      bracket: '#292929',
      string: '#2a2a2a',
      'doc-string': '#2b2b2b',
      character: '#2c2c2c',
      'attribute-value': '#2d2d2d',
      number: '#2e2e2e',
      boolean: '#2f2f2f',
      null: '#303030',
      regexp: '#313131',
      escape: '#323232',
      color: '#333333',
      url: '#343434',
      content: '#353535',
      heading: '#363636',
      'content-separator': '#373737',
      list: '#383838',
      quote: '#393939',
      emphasis: '#3a3a3a',
      strong: '#3b3b3b',
      link: '#3c3c3c',
      monospace: '#3d3d3d',
      strikethrough: '#3e3e3e',
      inserted: '#3f3f3f',
      deleted: '#404040',
      changed: '#414141',
      invalid: '#424242',
      meta: '#434343',
      'document-meta': '#444444',
      annotation: '#454545',
      'processing-instruction': '#464646',
    };
    const reader = {
      read: async (path: string) => (path === '/extensions/legacy-roles.json' ? JSON.stringify({ version: 1, themes: [legacy] }) : JSON.stringify({ version: 1, themes: [] })),
    };
    const snapshot = await catalog({ extensionFiles: ['/extensions/legacy-roles.json'], reader }).load();
    const resolved = snapshot.themes.find((entry) => entry.id === legacy.id);

    expect(snapshot.diagnostics).toEqual([]);
    expect(resolved?.editor.syntax).toMatchObject({
      comment: '#111111',
      'comment.documentation': '#121212',
      'entity.name.function': '#1f1f1f',
      'support.function': '#202020',
      'keyword.control': '#222222',
      'storage.type': '#232323',
      'constant.numeric': '#2e2e2e',
      'markup.inserted': '#3f3f3f',
      'markup.deleted': '#404040',
      invalid: '#424242',
      meta: '#434343',
    });
  });

  it('publishes built-ins, extensions, and user themes in source order', async () => {
    const extension = theme('publisher/night', 'Publisher Night');
    const user = theme('alice/custom', 'Alice Custom');
    const reader = {
      read: vi.fn(async (path: string) =>
        path === '/extensions/night.json' ? JSON.stringify({ version: 1, themes: [extension] }) : JSON.stringify({ version: 1, themes: [user] }),
      ),
    };
    const service = catalog({ extensionFiles: ['/extensions/night.json'], reader });

    await expect(service.load()).resolves.toMatchObject({
      defaultThemeId: 'pimote/light',
      themes: [
        expect.objectContaining({ id: 'pimote/light', source: 'builtin' }),
        expect.objectContaining({ id: 'pimote/dark', source: 'builtin' }),
        expect.objectContaining({ id: 'publisher/night', source: 'extension' }),
        expect.objectContaining({ id: 'alice/custom', source: 'user' }),
      ],
    });
  });

  it('rejects malformed files without blocking valid sources and records diagnostics', async () => {
    const reader = { read: vi.fn(async (path: string) => (path === '/extensions/bad.json' ? '{broken' : JSON.stringify({ version: 1, themes: [theme('alice/custom')] }))) };
    const service = catalog({ extensionFiles: ['/extensions/bad.json'], reader });

    await expect(service.load()).resolves.toMatchObject({
      themes: [expect.objectContaining({ id: 'pimote/light' }), expect.objectContaining({ id: 'pimote/dark' }), expect.objectContaining({ id: 'alice/custom' })],
      diagnostics: [expect.objectContaining({ path: '/extensions/bad.json' })],
    });
  });

  it('drops reserved built-in IDs and later duplicates instead of shadowing earlier entries', async () => {
    const extension = theme('pimote/light', 'Extension Light');
    const first = theme('publisher/duplicate', 'First');
    const later = theme('publisher/duplicate', 'Later');
    const reader = { read: vi.fn(async (path: string) => JSON.stringify({ version: 1, themes: path === '/extensions/themes.json' ? [extension, first, later] : [] })) };
    const service = catalog({ extensionFiles: ['/extensions/themes.json'], reader });

    await expect(service.load()).resolves.toMatchObject({
      themes: expect.arrayContaining([
        expect.objectContaining({ id: 'pimote/light', name: 'Pimote Light' }),
        expect.objectContaining({ id: 'publisher/duplicate', name: 'First' }),
      ]),
      diagnostics: expect.arrayContaining([expect.objectContaining({ themeId: 'pimote/light' }), expect.objectContaining({ themeId: 'publisher/duplicate' })]),
    });
  });

  it('resolves palette references and inheritance into complete token maps', async () => {
    const reader = {
      read: vi.fn(async (path: string) =>
        JSON.stringify({
          version: 1,
          themes:
            path === '/extensions/themes.json'
              ? [
                  {
                    ...theme('alice/base'),
                    palette: { accent: '#123456', inherited: '#789abc' },
                    ui: { ...theme('alice/base').ui, primary: { palette: 'accent' } },
                  },
                  {
                    ...theme('alice/child'),
                    extends: 'alice/base',
                    palette: { accent: '#abcdef' },
                    ui: { 'accent-surface': { palette: 'accent' }, primary: { palette: 'inherited' } },
                    editor: { surface: {}, syntax: {}, terminal: {} },
                  },
                ]
              : [],
        }),
      ),
    };
    const service = catalog({ extensionFiles: ['/extensions/themes.json'], reader });

    await expect(service.load()).resolves.toMatchObject({
      themes: expect.arrayContaining([
        expect.objectContaining({ id: 'alice/base', ui: expect.objectContaining({ primary: '#123456' }) }),
        expect.objectContaining({ id: 'alice/child', ui: expect.objectContaining({ primary: '#789abc', 'accent-surface': '#abcdef' }) }),
      ]),
    });
  });

  it('rejects inheritance cycles and unresolved references without loading partial themes', async () => {
    const reader = {
      read: vi.fn(async (path: string) =>
        JSON.stringify({
          version: 1,
          themes:
            path === '/extensions/themes.json'
              ? [
                  { ...theme('alice/a'), extends: 'alice/b' },
                  { ...theme('alice/b'), extends: 'alice/a' },
                  { ...theme('alice/missing'), extends: 'publisher/absent' },
                ]
              : [],
        }),
      ),
    };
    const service = catalog({ extensionFiles: ['/extensions/themes.json'], reader });

    await expect(service.load()).resolves.toMatchObject({
      themes: [expect.objectContaining({ id: 'pimote/light' }), expect.objectContaining({ id: 'pimote/dark' })],
      diagnostics: expect.arrayContaining([expect.objectContaining({ themeId: 'alice/a' }), expect.objectContaining({ themeId: 'alice/missing' })]),
    });
  });

  it.each([
    ['unsupported version', { version: 2, themes: [theme('alice/invalid')] }],
    ['missing required role', { version: 1, themes: [{ ...theme('alice/invalid'), ui: {} }] }],
    ['invalid color', { version: 1, themes: [{ ...theme('alice/invalid'), ui: { ...theme('alice/invalid').ui, primary: 'not-a-color' } }] }],
    ['missing palette reference', { version: 1, themes: [{ ...theme('alice/invalid'), ui: { ...theme('alice/invalid').ui, primary: { palette: 'absent' } } }] }],
  ])('rejects %s without blocking the built-ins', async (_description, input) => {
    const reader = { read: async (path: string) => (path === '/extensions/bad.json' ? JSON.stringify(input) : JSON.stringify({ version: 1, themes: [] })) };
    const snapshot = await catalog({ extensionFiles: ['/extensions/bad.json'], reader }).load();
    expect(snapshot.themes.some((entry) => entry.id === 'alice/invalid')).toBe(false);
    expect(snapshot.themes.some((entry) => entry.id === 'pimote/light')).toBe(true);
    expect(snapshot.diagnostics.some((diagnostic) => diagnostic.path === '/extensions/bad.json')).toBe(true);
  });

  it('reports one diagnostic per broken theme, not one per descendant', async () => {
    const descendant = { ...theme('alice/descendant'), extends: 'alice/broken' };
    const broken = theme('alice/broken');
    delete broken.ui.background;
    const reader = { read: async () => JSON.stringify({ version: 1, themes: [broken, descendant, { ...theme('alice/other'), extends: 'alice/descendant' }] }) };
    const snapshot = await catalog({ reader }).load();

    expect(snapshot.diagnostics.filter((diagnostic) => diagnostic.message.includes('ui.background'))).toHaveLength(1);
    expect(snapshot.diagnostics).toHaveLength(3);
  });

  it('rejects an inheritance chain that runs too deep', async () => {
    const chain = Array.from({ length: 100 }, (_, index) => ({ ...theme(`alice/level-${index}`), extends: index === 0 ? undefined : `alice/level-${index - 1}` })).reverse();
    const reader = { read: async () => JSON.stringify({ version: 1, themes: chain }) };
    const snapshot = await catalog({ reader }).load();

    expect(snapshot.diagnostics.some((diagnostic) => diagnostic.message.includes('inheritance chain exceeds'))).toBe(true);
  });

  it('accepts low-contrast colors without warnings', async () => {
    const lowContrast = theme('alice/low-contrast');
    lowContrast.ui.background = '#ffffff';
    lowContrast.ui.foreground = '#ffffff';
    const reader = { read: async () => JSON.stringify({ version: 1, themes: [lowContrast] }) };
    const snapshot = await catalog({ reader }).load();
    expect(snapshot.themes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'alice/low-contrast' })]));
    expect(snapshot.diagnostics).toEqual([]);
  });

  it('falls back without changing a saved theme when its parent disappears', async () => {
    let userThemes = [theme('alice/base')];
    const child = { ...theme('publisher/child'), extends: 'alice/base' };
    const reader = {
      read: async (path: string) => JSON.stringify({ version: 1, themes: path === '/extensions/themes.json' ? [child] : userThemes }),
    };
    const service = catalog({ extensionFiles: ['/extensions/themes.json'], reader });
    const prefs = new ThemePreferences({
      catalog: service,
      profiles: { selectedTheme: () => 'publisher/child', setSelectedTheme: async () => true },
    });
    await service.load();
    expect(prefs.resolve('alice').activeThemeId).toBe('publisher/child');
    userThemes = [];
    await service.reload();
    expect(prefs.resolve('alice')).toMatchObject({ selectedThemeId: 'publisher/child', activeThemeId: 'pimote/light' });
  });

  it('retains the last valid user contribution after an invalid edit', async () => {
    const read = vi
      .fn<ThemeCatalogOptions['reader']['read']>()
      .mockResolvedValueOnce(JSON.stringify({ version: 1, themes: [theme('alice/custom')] }))
      .mockResolvedValueOnce('{broken');
    const service = catalog({ reader: { read } });

    await service.load();
    await expect(service.reload()).resolves.toMatchObject({ themes: expect.arrayContaining([expect.objectContaining({ id: 'alice/custom' })]) });
  });

  it('watches the user file and publishes a revision when a valid edit changes themes', async () => {
    let userFile = JSON.stringify({ version: 1, themes: [] });
    let changed: (() => void) | undefined;
    const reader: ThemeCatalogOptions['reader'] = {
      read: async () => userFile,
      watch: (_path, listener) => {
        changed = listener;
        return () => {
          changed = undefined;
        };
      },
    };
    const service = catalog({ reader });
    const initial = await service.load();
    const update = new Promise<Awaited<ReturnType<ThemeCatalog['load']>>>((resolve) => {
      service.onChange(resolve);
    });
    userFile = JSON.stringify({ version: 1, themes: [theme('alice/custom')] });
    expect(changed).toBeDefined();
    changed?.();
    const snapshot = await update;
    expect(snapshot.revision).toBeGreaterThan(initial.revision);
    expect(snapshot.themes).toEqual(expect.arrayContaining([expect.objectContaining({ id: 'alice/custom' })]));
    await service.close();
  });

  it('updates the default, increments the revision, and notifies subscribers', async () => {
    const service = catalog();
    const seen: Array<number> = [];
    service.onChange((snapshot) => seen.push(snapshot.revision));

    const initial = await service.load();
    const changed = await service.setDefaultTheme('pimote/dark');

    expect(changed.defaultThemeId).toBe('pimote/dark');
    expect(changed.revision).toBeGreaterThan(initial.revision);
    expect(seen).toContain(changed.revision);
  });

  it('reuses frozen pre-resolved built-ins across reloads without re-resolving', async () => {
    let userThemes: Array<ReturnType<typeof theme>> = [];
    const reader = { read: vi.fn(async () => JSON.stringify({ version: 1, themes: userThemes })) };
    const service = catalog({ builtinThemes: builtinThemeDefinitions(), reader });

    const first = await service.load();
    const firstLight = first.themes.find((entry) => entry.id === 'pimote/light');
    expect(firstLight).toBeDefined();
    expect(Object.isFrozen(firstLight)).toBe(true);
    expect(Object.isFrozen(firstLight!.ui)).toBe(true);

    userThemes = [theme('alice/extra')];
    const second = await service.reload();
    const secondLight = second.themes.find((entry) => entry.id === 'pimote/light');
    expect(secondLight).toBe(firstLight);
  });

  it('caches parsed extension theme files by (path, mtimeMs, size) across user reloads', async () => {
    let extTheme = theme('publisher/night', 'Night v1');
    let extStat = { mtimeMs: 1000, size: 500 };
    let userThemes: Array<ReturnType<typeof theme>> = [];
    const read = vi.fn(async (path: string) =>
      path === '/extensions/night.json' ? JSON.stringify({ version: 1, themes: [extTheme] }) : JSON.stringify({ version: 1, themes: userThemes }),
    );
    const statFn = vi.fn(async (path: string) => (path === '/extensions/night.json' ? extStat : undefined));
    const service = catalog({
      extensionFiles: ['/extensions/night.json'],
      reader: { read, stat: statFn },
    });

    const first = await service.load();
    expect(first.themes.find((entry) => entry.id === 'publisher/night')?.name).toBe('Night v1');
    expect(read.mock.calls.filter(([p]) => p === '/extensions/night.json')).toHaveLength(1);

    // User file changes; extension file stat is unchanged -> no extension re-read.
    userThemes = [theme('alice/user-1')];
    const second = await service.reload();
    expect(second.revision).toBeGreaterThan(first.revision);
    expect(read.mock.calls.filter(([p]) => p === '/extensions/night.json')).toHaveLength(1);

    // Extension file stat changes -> re-read and re-parsed.
    extTheme = theme('publisher/night', 'Night v2');
    extStat = { mtimeMs: 2000, size: 500 };
    const third = await service.reload();
    expect(third.themes.find((entry) => entry.id === 'publisher/night')?.name).toBe('Night v2');
    expect(read.mock.calls.filter(([p]) => p === '/extensions/night.json')).toHaveLength(2);
  });

  it('does not bump revision on reload when themes and diagnostics are unchanged', async () => {
    const service = catalog();
    const listener = vi.fn();
    service.onChange(listener);

    const initial = await service.load();
    expect(listener).toHaveBeenCalledTimes(1);

    const unchanged = await service.reload();
    expect(unchanged.revision).toBe(initial.revision);
    expect(listener).toHaveBeenCalledTimes(1);

    await service.setDefaultTheme('pimote/dark');
    expect(listener).toHaveBeenCalledTimes(2);
    const afterDefault = await service.reload();
    expect(afterDefault.revision).toBe(initial.revision + 1);
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe('defaultThemeBackground', () => {
  it('returns the default theme background from the snapshot', () => {
    const snapshot = { revision: 1, defaultThemeId: 'pimote/dark', themes: [resolvedTheme('pimote/light'), resolvedTheme('pimote/dark')], diagnostics: [] };
    expect(defaultThemeBackground(snapshot)).toBe('#111111');
  });

  it('returns undefined when the snapshot has no default theme match', () => {
    const snapshot = { revision: 0, defaultThemeId: 'missing', themes: [], diagnostics: [] };
    expect(defaultThemeBackground(snapshot)).toBe(undefined);
  });

  it('returns undefined without a snapshot', () => {
    expect(defaultThemeBackground(undefined)).toBe(undefined);
  });
});
