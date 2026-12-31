import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createPimoteExtensionHost } from './index.js';
import type { PimoteConfiguredPackage, PimotePackageManager } from './index.js';

let extensionDirectory: string;

beforeEach(async () => {
  extensionDirectory = await mkdtemp(join(tmpdir(), 'pimote-extensions-test-'));
});

afterEach(async () => {
  await rm(extensionDirectory, { recursive: true, force: true });
});

async function writeExtension(path: string, source: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, source, 'utf8');
}

function packageManager(packages: ReadonlyArray<PimoteConfiguredPackage>): PimotePackageManager {
  return {
    listConfiguredPackages: () => packages,
    getInstalledPath: (source, scope) => packages.find((pkg) => pkg.source === source && pkg.scope === scope)?.installedPath,
  };
}

function sourceCode(id: string, settingsPath: string): string {
  return [
    'export default (context) => {',
    `  context.workspaces.registerSource({ id: ${JSON.stringify(id)}, list: async () => [] });`,
    `  context.settings.registerFile(${JSON.stringify(settingsPath)});`,
    '};',
  ].join('\n');
}

describe('Pimote extension discovery', () => {
  it('loads direct JavaScript/TypeScript modules and extension directories in discovery order', async () => {
    const direct = join(extensionDirectory, '01-direct.mjs');
    const typed = join(extensionDirectory, '02-typed.ts');
    const directoryEntry = join(extensionDirectory, '03-directory', 'entry.mjs');
    await writeExtension(direct, sourceCode('direct', './direct.md'));
    await writeExtension(typed, sourceCode('typed', './typed.md'));
    await writeExtension(join(extensionDirectory, '03-directory', 'package.json'), JSON.stringify({ name: 'directory-extension', main: './entry.mjs' }));
    await writeExtension(directoryEntry, sourceCode('directory', './directory.md'));

    const host = createPimoteExtensionHost({ extensionDirectory });
    const registry = await host.start();

    expect(registry.sources.map((source) => source.id)).toEqual(['direct', 'typed', 'directory']);
    expect(registry.settingsFiles).toEqual([
      resolve(extensionDirectory, 'direct.md'),
      resolve(extensionDirectory, 'typed.md'),
      resolve(extensionDirectory, '03-directory', 'directory.md'),
    ]);
    await host.shutdown();
  });

  it('resolves SDK imports in a user extension from the Pimote runtime', async () => {
    await writeExtension(
      join(extensionDirectory, 'sdk-probe.ts'),
      [
        `import '@pimote/sdk';`,
        `import { answerActivity } from '@pimote/sdk/activity';`,
        `import '@pimote/sdk/panels';`,
        `import '@pimote/sdk/pimote';`,
        `import '@pimote/sdk/workspaces';`,
        `export default (context) => { context.workspaces.registerSource({ id: typeof answerActivity, list: async () => [] }); };`,
      ].join('\n'),
    );

    const host = createPimoteExtensionHost({ extensionDirectory });
    try {
      const registry = await host.start();
      expect(registry.sources.map((source) => source.id)).toEqual(['function']);
    } finally {
      await host.shutdown();
    }
  });

  it('keeps a registered missing settings file in the runtime registry', async () => {
    await writeExtension(join(extensionDirectory, 'missing.mjs'), sourceCode('missing', './not-created.md'));

    const host = createPimoteExtensionHost({ extensionDirectory });
    const registry = await host.start();

    expect(registry.settingsFiles).toEqual([resolve(extensionDirectory, 'not-created.md')]);
    await host.shutdown();
  });
});

describe('external harness registration', () => {
  function register(id: string, label = id): string {
    return `context.conversations.registerHarness({
      id: ${JSON.stringify(id)}, label: ${JSON.stringify(label)},
      async open({ externalId }) {
        return { externalId: externalId ?? 'new-conversation', async prompt() { return 'completed'; }, async cancel() {}, async dispose() {} };
      },
    });`;
  }

  it('exposes registered harnesses and replaces them on reload', async () => {
    const entry = join(extensionDirectory, 'adapter.mjs');
    await writeExtension(entry, `export default (context) => { ${register('first', 'First Harness')} ${register('second')} };`);
    const host = createPimoteExtensionHost({ extensionDirectory });
    expect(host.harnesses).toEqual([]);
    await host.start();

    expect(host.harnesses.map(({ id }) => id)).toEqual(['first', 'second']);
    const harness = host.harnesses[0];
    expect(harness.label).toBe('First Harness');
    const conversation = await harness.open({
      cwd: extensionDirectory,
      externalId: 'prior-conversation',
      signal: new AbortController().signal,
      mcpServers: [],
      emit: () => {},
      onExit: () => {},
    });
    expect(conversation.externalId).toBe('prior-conversation');
    await conversation.dispose();

    await writeExtension(entry, `export default (context) => { ${register('replacement')} };`);
    await host.reload();
    expect(host.harnesses.map(({ id }) => id)).toEqual(['replacement']);
    await host.shutdown();
    expect(host.harnesses).toEqual([]);
  });

  it.each([
    { failure: 'another extension uses the ID', invalid: register('first'), message: /duplicate.*first/i },
    { failure: 'the same extension uses the ID twice', invalid: register('staged'), message: /duplicate.*staged/i },
    { failure: 'the ID is reserved', invalid: register('pi'), message: /reserved/i },
    {
      failure: 'the adapter has no open function',
      invalid: 'context.conversations.registerHarness({ id: "incomplete", label: "Incomplete" });',
      message: /invalid external harness/i,
    },
  ])('discards all registrations from a factory when $failure', async ({ invalid, message }) => {
    const broken = join(extensionDirectory, '02-broken.mjs');
    await writeExtension(join(extensionDirectory, '01-first.mjs'), `export default (context) => { ${register('first')} };`);
    await writeExtension(broken, `export default (context) => { context.settings.registerFile('./broken.md'); ${register('staged')} ${invalid} };`);
    await writeExtension(join(extensionDirectory, '03-last.mjs'), `export default (context) => { ${register('last')} };`);
    const host = createPimoteExtensionHost({ extensionDirectory });

    const registry = await host.start();
    expect(host.harnesses.map(({ id }) => id)).toEqual(['first', 'last']);
    expect(registry.settingsFiles).toEqual([]);
    expect(registry.diagnostics).toContainEqual({ path: broken, message: expect.stringMatching(message) });
    await host.shutdown();
  });
});

describe('Pimote package adaptation', () => {
  it('loads only user package pimote.extensions entries, not pi.extensions or project packages', async () => {
    const userPackage = join(extensionDirectory, 'user-package');
    const projectPackage = join(extensionDirectory, 'project-package');
    await writeExtension(join(userPackage, 'src', 'pimote.mjs'), sourceCode('user-pimote', './user.md'));
    await writeExtension(join(userPackage, 'src', 'pi-only.mjs'), sourceCode('must-not-load-pi', './pi.md'));
    await writeExtension(join(projectPackage, 'src', 'pimote.mjs'), sourceCode('must-not-load-project', './project.md'));
    await writeFile(
      join(userPackage, 'package.json'),
      JSON.stringify({
        name: 'user-package',
        pi: { extensions: ['./src/pi-only.mjs'] },
        pimote: { extensions: ['./src/pimote.mjs'] },
      }),
      'utf8',
    );
    await writeFile(join(projectPackage, 'package.json'), JSON.stringify({ name: 'project-package', pimote: { extensions: ['./src/pimote.mjs'] } }), 'utf8');

    const host = createPimoteExtensionHost({
      extensionDirectory,
      packageManager: packageManager([
        { source: 'npm:user-package', scope: 'user', filtered: false, installedPath: userPackage },
        { source: 'npm:project-package', scope: 'project', filtered: false, installedPath: projectPackage },
      ]),
    });
    const registry = await host.start();

    expect(registry.sources.map((source) => source.id)).toEqual(['user-pimote']);
    expect(registry.settingsFiles).toEqual([resolve(userPackage, 'src', 'user.md')]);
    await host.shutdown();
  });
});

describe('Pimote extension lifecycle', () => {
  const stateKey = '__pimoteExtensionLifecycleContractTest';

  afterEach(() => {
    delete (globalThis as Record<string, unknown>)[stateKey];
  });

  it('awaits shutdown handlers, invalidates old registrations, and replaces the registry on reload', async () => {
    (globalThis as Record<string, unknown>)[stateKey] = { runs: 0, shutdowns: 0, contexts: [] };
    await writeExtension(
      join(extensionDirectory, 'lifecycle.mjs'),
      [
        `const state = globalThis[${JSON.stringify(stateKey)}];`,
        'export default (context) => {',
        '  state.runs += 1;',
        '  state.contexts.push(context);',
        '  context.workspaces.registerSource({ id: `lifecycle-${state.runs}`, list: async () => [] });',
        "  context.on('shutdown', () => { state.shutdowns += 1; });",
        '};',
      ].join('\n'),
    );

    const host = createPimoteExtensionHost({ extensionDirectory });
    const first = await host.start();
    const state = (
      globalThis as Record<
        string,
        {
          runs: number;
          shutdowns: number;
          contexts: Array<{ workspaces: { registerSource(source: unknown): void }; settings: { registerFile(path: string): void } }>;
        }
      >
    )[stateKey];
    expect(first.sources.map((source) => source.id)).toEqual(['lifecycle-1']);
    expect(state.runs).toBe(1);

    const oldContext = state.contexts[0];
    const second = await host.reload();
    oldContext.workspaces.registerSource({ id: 'stale-registration', list: async () => [] });
    oldContext.settings.registerFile('./stale-settings.md');

    expect(state.shutdowns).toBe(1);
    expect(state.runs).toBe(2);
    expect(second.sources.map((source) => source.id)).toEqual(['lifecycle-2']);
    expect(host.getRegistry().sources.map((source) => source.id)).not.toContain('stale-registration');
    expect(host.getRegistry().settingsFiles).not.toContain(resolve(extensionDirectory, 'stale-settings.md'));

    await host.shutdown();
    expect(state.shutdowns).toBe(2);
  });

  it('serializes concurrent reloads without overlapping factories or shutdown', async () => {
    (globalThis as Record<string, unknown>)[stateKey] = { runs: 0, shutdowns: 0, contexts: [] };
    await writeExtension(
      join(extensionDirectory, 'serialized.mjs'),
      [
        `const state = globalThis[${JSON.stringify(stateKey)}];`,
        'export default (context) => {',
        '  state.runs += 1;',
        '  context.workspaces.registerSource({ id: `serialized-${state.runs}`, list: async () => [] });',
        "  context.on('shutdown', () => { state.shutdowns += 1; });",
        '};',
      ].join('\n'),
    );

    const host = createPimoteExtensionHost({ extensionDirectory });
    await host.start();
    const [first, second] = await Promise.all([host.reload(), host.reload()]);
    const state = (globalThis as Record<string, { runs: number; shutdowns: number }>)[stateKey];

    expect(state.runs).toBeGreaterThan(1);
    expect(state.shutdowns).toBe(state.runs - 1);
    expect(first.sources.length).toBe(1);
    expect(second.sources.length).toBe(1);
    expect(host.getRegistry().sources.map((source) => source.id)).toEqual([`serialized-${state.runs}`]);
    await host.shutdown();
  });

  it('waits for asynchronous shutdown and reloads changed module contents', async () => {
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const deliveries: Array<{ subscriber: string; path: string }> = [];
    (globalThis as Record<string, unknown>)[stateKey] = { gate, entered, active: false, overlap: false, deliveries };
    const entry = join(extensionDirectory, 'fresh.mjs');
    await writeExtension(
      entry,
      [
        `const state = globalThis[${JSON.stringify(stateKey)}];`,
        'export default (context) => {',
        '  if (state.active) state.overlap = true;',
        "  context.workspaces.registerSource({ id: 'old', list: async () => [] });",
        "  context.on('conversation_archived', (path) => state.deliveries.push({ subscriber: 'old', path }));",
        "  context.on('shutdown', async () => { state.active = true; state.entered(); await state.gate; state.active = false; });",
        '};',
      ].join('\n'),
    );
    const host = createPimoteExtensionHost({ extensionDirectory });
    await host.start();
    await writeExtension(
      entry,
      [
        `const state = globalThis[${JSON.stringify(stateKey)}];`,
        'export default (context) => {',
        '  if (state.active) state.overlap = true;',
        "  context.workspaces.registerSource({ id: 'new', list: async () => [] });",
        "  context.on('conversation_archived', (path) => state.deliveries.push({ subscriber: 'new', path }));",
        '};',
      ].join('\n'),
    );
    host.notifyConversationArchived('/conversations/first.jsonl');
    await vi.waitFor(() => expect(deliveries).toContainEqual({ subscriber: 'old', path: '/conversations/first.jsonl' }));
    const first = host.reload();
    await started;
    host.notifyConversationArchived('/conversations/during-reload.jsonl');
    const second = host.reload();
    const state = (globalThis as Record<string, { active: boolean; overlap: boolean }>)[stateKey];
    expect(host.getRegistry().sources.map((source) => source.id)).not.toContain('new');
    release();
    await Promise.all([first, second]);
    expect(state.overlap).toBe(false);
    expect(host.getRegistry().sources.map((source) => source.id)).toEqual(['new']);
    host.notifyConversationArchived('/conversations/next.jsonl');
    await vi.waitFor(() => expect(deliveries).toContainEqual({ subscriber: 'new', path: '/conversations/next.jsonl' }));
    expect(deliveries).toEqual([
      { subscriber: 'old', path: '/conversations/first.jsonl' },
      { subscriber: 'new', path: '/conversations/next.jsonl' },
    ]);
    await host.shutdown();
  });

  it('runs later shutdown handlers when a failed handler throws a value without a string representation', async () => {
    const drained = vi.fn();
    (globalThis as Record<string, unknown>)[stateKey] = { drained };
    await writeExtension(
      join(extensionDirectory, 'shutdown.mjs'),
      [
        `const state = globalThis[${JSON.stringify(stateKey)}];`,
        'export default (context) => {',
        "  context.on('shutdown', () => { throw Object.create(null); });",
        "  context.on('shutdown', () => state.drained());",
        '};',
      ].join('\n'),
    );

    const host = createPimoteExtensionHost({ extensionDirectory });
    await host.start();
    await host.shutdown();
    expect(drained).toHaveBeenCalled();
  });

  it('isolates module failures, reports diagnostics, and still replaces a failed runtime', async () => {
    const good = join(extensionDirectory, 'good.mjs');
    const brokenLoad = join(extensionDirectory, 'broken-load.mjs');
    const brokenFactory = join(extensionDirectory, 'broken-factory.mjs');
    await writeExtension(good, sourceCode('good', './good.md'));
    await writeExtension(brokenLoad, "throw new Error('broken load');");
    await writeExtension(brokenFactory, "export default () => { throw new Error('broken factory'); };");

    const host = createPimoteExtensionHost({ extensionDirectory });
    const first = await host.start();
    expect(first.sources.map((source) => source.id)).toEqual(['good']);
    expect(first.diagnostics).toHaveLength(2);
    expect(first.diagnostics).toEqual(
      expect.arrayContaining([
        { path: brokenLoad, message: expect.stringContaining('broken load') },
        { path: brokenFactory, message: expect.stringContaining('broken factory') },
      ]),
    );

    await rm(good);
    const second = await host.reload();
    expect(second.sources).toEqual([]);
    expect(second.diagnostics).toHaveLength(2);
    expect(second.diagnostics).toEqual(
      expect.arrayContaining([
        { path: brokenLoad, message: expect.stringContaining('broken load') },
        { path: brokenFactory, message: expect.stringContaining('broken factory') },
      ]),
    );
    expect(host.getRegistry().sources).toEqual([]);
    await host.shutdown();
  });
});
