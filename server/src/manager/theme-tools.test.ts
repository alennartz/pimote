import { compile } from '@earendil-works/pi-schema';
import type { JsonSchema } from '@earendil-works/pi-schema';
import { describe, expect, it, vi } from 'vitest';
import { createManagerChildExtension, createManagerExtension } from './extension.js';
import type { ManagerThemeAssignment as ThemeAssignment, ManagerThemeDemoBundle as ThemeDemoBundle, ManagerThemePort as ThemePort, ManagerToolContext } from './types.js';

type FakeTool = {
  name: string;
  exposure?: string;
  parameters: JsonSchema;
  prepareArguments: (args: unknown) => object;
  outputSchema: JsonSchema;
  execute: (...args: Array<unknown>) => Promise<{ structuredContent: any; isError?: boolean }>;
};

type FakePi = {
  tools: Array<FakeTool>;
  api: any;
  activeTools: Array<string>;
  conversationStart: (() => void | Promise<void>) | undefined;
};

function makeFakePi(): FakePi {
  const tools: Array<FakeTool> = [];
  const activeTools = ['read', 'bash', 'edit', 'write'];
  const fake: FakePi = { tools, api: undefined, activeTools, conversationStart: undefined };
  fake.api = {
    registerTool(def: FakeTool) {
      tools.push(def);
    },
    on(event: string, handler: () => void | Promise<void>) {
      if (event === 'session_start') {
        fake.conversationStart = handler;
      }
    },
    getActiveTools: vi.fn(() => [...activeTools]),
    setActiveTools: vi.fn((next: Array<string>) => {
      activeTools.splice(0, activeTools.length, ...next);
    }),
    events: { emit() {}, on: () => () => {} },
  };
  return fake;
}

function toolNamed(tools: Array<FakeTool>, name: string): FakeTool {
  const tool = tools.find((candidate) => candidate.name === name);
  if (!tool) {
    throw new Error(`${name} was not registered`);
  }
  return tool;
}

function registerThemeTools(themePort: ThemePort, factory = createManagerExtension): FakePi {
  const fake = makeFakePi();
  void factory({ themes: themePort } as unknown as ManagerToolContext)(fake.api);
  return fake;
}

function assignment(user: string, selectedThemeId: string | null): ThemeAssignment {
  return {
    user,
    selectedThemeId,
    activeThemeId: selectedThemeId ?? 'pimote/light',
    themeName: selectedThemeId === 'pimote/dark' ? 'Pimote Dark' : 'Pimote Light',
    colorScheme: selectedThemeId === 'pimote/dark' ? 'dark' : 'light',
    source: 'builtin',
  };
}

describe('manager theme tools', () => {
  it('keeps assignment discoverable and restricts preview orchestration to the model', async () => {
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => []),
      setKnownUserTheme: vi.fn(async (user, themeId) => assignment(user, themeId)),
      prepareDemo: vi.fn(async () => ({ folderPath: '/tmp/theme-demo', title: 'Theme demo', themeIds: [], diagnostics: [] })),
    };
    const fake = registerThemeTools(themePort);

    expect(toolNamed(fake.tools, 'pimote_set_theme').exposure).toBe('deferred');
    expect(toolNamed(fake.tools, 'pimote_theme_demo').exposure).toBe('model-only');
    expect(fake.conversationStart).toBeDefined();

    await fake.conversationStart?.();
    expect(fake.api.setActiveTools).toHaveBeenCalledWith(['read', 'bash', 'edit', 'write', 'tool_search']);
  });

  it.each([
    ['root', createManagerExtension],
    ['child', createManagerChildExtension],
  ] as const)('sets an explicitly named known user from a Manager %s', async (_, factory) => {
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => [{ name: 'alice', conversationCount: 2 }]),
      setKnownUserTheme: vi.fn(async (user, themeId) => assignment(user, themeId)),
      prepareDemo: vi.fn(),
    };
    const fake = registerThemeTools(themePort, factory);
    const tool = toolNamed(fake.tools, 'pimote_set_theme');
    expect(tool.exposure).toBe('deferred');
    await fake.conversationStart?.();
    expect(fake.activeTools).toContain('tool_search');

    const result = await tool.execute('call-1', { user: 'alice', themeId: 'pimote/dark' }, undefined, undefined, {});

    expect(themePort.setKnownUserTheme).toHaveBeenCalledWith('alice', 'pimote/dark');
    expect(result.structuredContent).toMatchObject(assignment('alice', 'pimote/dark'));
    expect(compile(tool.outputSchema).errors(result.structuredContent)).toEqual([]);
    expect(result.isError).toBeUndefined();
  });

  it('uses default when it is the sole known user and user is omitted', async () => {
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => [{ name: 'default', conversationCount: 1 }]),
      setKnownUserTheme: vi.fn(async (user, themeId) => assignment(user, themeId)),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');

    const args = tool.prepareArguments({ themeId: 'pimote/dark' });
    expect(compile(tool.parameters).errors(args)).toEqual([]);
    await tool.execute('call-1', args, undefined, undefined, {});

    expect(themePort.setKnownUserTheme).toHaveBeenCalledWith('default', 'pimote/dark');
  });

  it('only clears a saved preference for an explicit null ID', async () => {
    const themePort: ThemePort = {
      listKnownUsers: () => [{ name: 'default', conversationCount: 1 }],
      setKnownUserTheme: vi.fn(async (user, themeId) => assignment(user, themeId)),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');
    expect(() => tool.prepareArguments({ user: null, themeId: '' })).toThrow();
    expect(() => tool.prepareArguments({ user: null })).toThrow();
    expect(() => tool.prepareArguments({ user: '', themeId: null })).toThrow();
    const args = tool.prepareArguments({ user: null, themeId: null });
    const result = await tool.execute('clear', args);
    expect(themePort.setKnownUserTheme).toHaveBeenCalledWith('default', null);
    expect(result.structuredContent).toMatchObject({ selectedThemeId: null, activeThemeId: 'pimote/light', error: null });
  });

  it('rejects an explicitly blank user even when default is the sole known user', async () => {
    const users = [{ name: 'default', conversationCount: 1 }];
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => users),
      setKnownUserTheme: vi.fn(),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');

    const result = await tool.execute('call-1', { user: ' ', themeId: 'pimote/dark' }, undefined, undefined, {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ users, error: expect.stringMatching(/known user/i) });
    expect(themePort.setKnownUserTheme).not.toHaveBeenCalled();
  });

  it.each([
    ['no known users', []],
    [
      'multiple known users',
      [
        { name: 'alice', conversationCount: 1 },
        { name: 'bob', conversationCount: 1 },
      ],
    ],
    ['one non-default known user', [{ name: 'alice', conversationCount: 1 }]],
  ])('rejects omitted user with %s and returns the known users', async (_label, users) => {
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => users),
      setKnownUserTheme: vi.fn(),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');

    const result = await tool.execute('call-1', { themeId: 'pimote/dark' }, undefined, undefined, {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ users });
    expect(result.structuredContent.error).toMatch(/specify.*user/i);
    expect(themePort.setKnownUserTheme).not.toHaveBeenCalled();
  });

  it('rejects an explicit unknown user without calling the theme port', async () => {
    const users = [{ name: 'alice', conversationCount: 2 }];
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => users),
      setKnownUserTheme: vi.fn(),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');

    const result = await tool.execute('call-1', { user: 'bob', themeId: null }, undefined, undefined, {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ users, error: expect.stringMatching(/known user/i) });
    expect(themePort.setKnownUserTheme).not.toHaveBeenCalled();
  });

  it('returns the known-user list when the theme port rejects a valid user request', async () => {
    const users = [{ name: 'alice', conversationCount: 2 }];
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => users),
      setKnownUserTheme: vi.fn(async () => {
        throw new Error('Unknown theme: alice/missing');
      }),
      prepareDemo: vi.fn(),
    };
    const tool = toolNamed(registerThemeTools(themePort).tools, 'pimote_set_theme');

    const result = await tool.execute('call-1', { user: 'alice', themeId: 'alice/missing' }, undefined, undefined, {});

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ users, error: expect.stringMatching(/unknown theme/i) });
    expect(compile(tool.outputSchema).errors(result.structuredContent)).toEqual([]);
  });

  it('does not start a mutation on an aborted turn or host a cancelled preview', async () => {
    const abort = new AbortController();
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(),
      setKnownUserTheme: vi.fn(),
      prepareDemo: vi.fn(async () => {
        abort.abort('cancelled');
        return { folderPath: '/tmp/demo', title: 'Demo', themeIds: ['draft'], diagnostics: [] };
      }),
    };
    const { tools } = registerThemeTools(themePort);
    const executeTool = vi.fn();
    await expect(toolNamed(tools, 'pimote_theme_demo').execute('preview', { path: '/tmp/draft.json' }, abort.signal, undefined, { executeTool })).rejects.toMatchObject({
      name: 'AbortError',
    });
    await expect(toolNamed(tools, 'pimote_set_theme').execute('clear', { user: 'alice', themeId: null }, abort.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(executeTool).not.toHaveBeenCalled();
    expect(themePort.listKnownUsers).not.toHaveBeenCalled();
    expect(themePort.setKnownUserTheme).not.toHaveBeenCalled();
  });

  it('reports a committed preference even if the turn was cancelled during the write', async () => {
    const abort = new AbortController();
    const { tools } = registerThemeTools({
      listKnownUsers: () => [{ name: 'alice', conversationCount: 1 }],
      setKnownUserTheme: async (user, themeId) => {
        abort.abort();
        return assignment(user, themeId);
      },
      prepareDemo: vi.fn(),
    });
    const result = await toolNamed(tools, 'pimote_set_theme').execute('save', { user: 'alice', themeId: 'pimote/dark' }, abort.signal);
    expect(result.structuredContent).toMatchObject({ user: 'alice', selectedThemeId: 'pimote/dark', error: null });
  });

  it('preserves draft diagnostics and valid theme IDs when hosting fails', async () => {
    const diagnostic = { path: '/tmp/draft.json', message: 'Invalid palette' };
    const { tools } = registerThemeTools({
      listKnownUsers: vi.fn(),
      setKnownUserTheme: vi.fn(),
      prepareDemo: async () => ({ folderPath: '/tmp/demo', title: 'Demo', themeIds: ['draft'], diagnostics: [diagnostic] }),
    });
    const executeTool = async () => ({ isError: true, result: { structuredContent: { error: 'Host unavailable' } } });
    const tool = toolNamed(tools, 'pimote_theme_demo');
    const result = await tool.execute('preview', { path: '/tmp/draft.json' }, undefined, undefined, { executeTool });
    expect(result.isError).toBe(true);
    expect(compile(tool.outputSchema).errors(result.structuredContent)).toEqual([]);
    expect(result.structuredContent).toMatchObject({ error: expect.stringContaining('Host unavailable'), diagnostics: [diagnostic], themeIds: ['draft'] });
  });

  it('prepares a theme demo and delegates bundle hosting to the existing static-host tool', async () => {
    const bundle: ThemeDemoBundle = {
      folderPath: '/tmp/theme-demo-draft',
      title: 'Theme demo: draft.json',
      themeIds: ['alice/custom'],
      diagnostics: [{ path: '/tmp/draft.json', message: 'one invalid entry', themeId: 'alice/broken', source: 'user' }],
    };
    const themePort: ThemePort = {
      listKnownUsers: vi.fn(() => []),
      setKnownUserTheme: vi.fn(),
      prepareDemo: vi.fn(async () => bundle),
    };
    const fake = registerThemeTools(themePort);
    const executeTool = vi.fn(async (name: string, args: Record<string, unknown>) => {
      expect(name).toBe('pimote_static_host');
      expect(args).toEqual(expect.objectContaining({ folder: bundle.folderPath, title: bundle.title }));
      return { result: { structuredContent: { slug: 'theme-demo', url: '/s/theme-demo/' } } };
    });
    const tool = toolNamed(fake.tools, 'pimote_theme_demo');

    const result = await tool.execute('call-1', { path: '/tmp/draft.json' }, undefined, undefined, { executeTool });

    expect(themePort.prepareDemo).toHaveBeenCalledWith('/tmp/draft.json', undefined);
    expect(executeTool).toHaveBeenCalledTimes(1);
    expect(compile(tool.outputSchema).errors(result.structuredContent)).toEqual([]);
    expect(result.structuredContent).toEqual({
      error: null,
      slug: 'theme-demo',
      url: '/s/theme-demo/',
      themeIds: bundle.themeIds,
      diagnostics: bundle.diagnostics,
    });
  });
});
