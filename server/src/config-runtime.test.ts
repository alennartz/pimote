import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigRuntime } from './config-runtime.js';
import type { PimoteConfig } from './config.js';

let dir: string;
let path: string;
const initial: PimoteConfig = { roots: ['/roots'], managerRoot: '/manager', port: 3000, idleTimeout: 1000, bufferSize: 100 };
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'config-runtime-'));
  path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(initial));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
const runtime = () => new ConfigRuntime({ configPath: path, config: initial });

describe('Native config runtime', () => {
  it.each([
    '{',
    '[]',
    '{"roots":null}',
    '{"roots":["/roots"],"settingsFiles":[3]}',
    '{"roots":["/roots"],"personaExtensions":"notes.ts"}',
    '{"roots":["/roots"],"personaExtensions":[3]}',
    '{"roots":["/roots"],"personaExtensions":[" "]}',
  ])('rejects invalid native config %s without changing disk or live state', async (content) => {
    const config = runtime();
    await expect(config.putFile(path, content)).rejects.toThrow();
    expect(await readFile(path, 'utf8')).toBe(JSON.stringify(initial));
    expect(config.snapshot().roots).toEqual(initial.roots);
  });

  it('allows removing every scan root from an existing setup', async () => {
    const config = runtime();
    await config.putFile(path, JSON.stringify({ ...initial, roots: [] }));
    expect(config.snapshot().roots).toEqual([]);
  });

  it('accepts omitted settingsFiles and preserves configured order when present', () => {
    const config = runtime();
    expect(config.validate('{"roots":["/roots"]}').settingsFiles).toBeUndefined();
    expect(config.validate('{"roots":["/roots"],"settingsFiles":["b.md","a.md"]}').settingsFiles).toEqual(['b.md', 'a.md']);
  });

  it('serializes a config reload after a write and its asynchronous listeners', async () => {
    const secondContent = JSON.stringify({ ...initial, appName: 'Second' });
    const config = new ConfigRuntime({
      configPath: path,
      config: initial,
      reader: { read: async () => secondContent },
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    let signalFirst!: () => void;
    const firstCalled = new Promise<void>((resolve) => {
      signalFirst = resolve;
    });
    config.onChange(async ({ current }) => {
      if (current.appName === 'First') {
        signalFirst();
        await waiting;
      }
    });

    const firstContent = JSON.stringify({ ...initial, appName: 'First' });
    const first = config.putFile(path, firstContent);
    await firstCalled;
    const second = config.reloadFromDisk();
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const whileWaiting = config.snapshot().appName;

    release();
    await Promise.all([first, second]);
    expect(whileWaiting).toBe('First');
    expect(config.snapshot().appName).toBe('Second');
    expect(await readFile(path, 'utf8')).toBe(firstContent);
  });

  it('orders native validation and writes after asynchronous change notifications', async () => {
    const config = runtime();
    const firstStarted = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    const events: Array<string> = [];
    config.onChange(async ({ current }) => {
      events.push(`${current.appName}:start`);
      if (current.appName === 'First') {
        firstStarted.resolve();
        await releaseFirst.promise;
      }
      events.push(`${current.appName}:end`);
    });
    config.onChange(({ current }) => {
      events.push(`${current.appName}:next`);
    });

    const firstContent = JSON.stringify({ ...initial, appName: 'First' });
    const secondContent = JSON.stringify({ ...initial, appName: 'Second' });
    let firstComplete = false;
    const first = config.putFile(path, firstContent).then(() => {
      firstComplete = true;
    });
    await firstStarted.promise;
    let invalidComplete = false;
    const invalid = config.putFile(path, '{').then(
      () => {
        invalidComplete = true;
        return false;
      },
      () => {
        invalidComplete = true;
        return true;
      },
    );
    const second = config.putFile(path, secondContent);
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
    const whileWaiting = { content: await readFile(path, 'utf8'), appName: config.snapshot().appName, firstComplete, invalidComplete };

    releaseFirst.resolve();
    const [, invalidRejected] = await Promise.all([first, invalid, second]);
    expect(whileWaiting).toEqual({ content: firstContent, appName: 'First', firstComplete: false, invalidComplete: false });
    expect(invalidRejected).toBe(true);
    expect(await readFile(path, 'utf8')).toBe(secondContent);
    expect(config.snapshot().appName).toBe('Second');
    expect(events).toEqual(['First:start', 'First:end', 'First:next', 'Second:start', 'Second:end', 'Second:next']);
  });

  it('reloads immediate and per-session fields while preserving startup-only port and managerRoot', async () => {
    const original: PimoteConfig = {
      ...initial,
      appName: 'OldName',
      defaultTheme: 'pimote/light',
      updateCheck: true,
      vapidPublicKey: 'old-public',
      vapidPrivateKey: 'old-private',
      vapidEmail: 'old@example.com',
      voice: { speechmuxSignalUrl: 'wss://old', speechmuxLlmWsUrl: 'ws://old' },
      apps: { publicUrlTemplate: 'https://{slug}.old.test', caddyAdminUrl: 'http://127.0.0.1:2019', caddyListen: ':8080', caddyServerName: 'pimote_apps' },
    };
    const config = new ConfigRuntime({ configPath: path, config: original });
    const candidate: PimoteConfig = {
      ...original,
      roots: ['/changed'],
      managerRoot: '/changed-manager',
      port: 9999,
      appName: 'NewName',
      defaultTheme: 'pimote/dark',
      settingsFiles: ['extra.md'],
      defaultInterpreterModel: 'voice/model',
      idleTimeout: 2000,
      bufferSize: 200,
      updateCheck: false,
      vapidPublicKey: 'new-public',
      vapidPrivateKey: 'new-private',
      vapidEmail: 'new@example.com',
      voice: { speechmuxSignalUrl: 'wss://new', speechmuxLlmWsUrl: 'ws://new' },
      apps: { publicUrlTemplate: 'https://{slug}.new.test', caddyAdminUrl: 'http://127.0.0.1:2020', caddyListen: ':8080', caddyServerName: 'pimote_apps' },
    };
    await config.putFile(path, JSON.stringify(candidate));
    const applied = config.snapshot();
    for (const field of [
      'roots',
      'appName',
      'defaultTheme',
      'settingsFiles',
      'defaultInterpreterModel',
      'idleTimeout',
      'bufferSize',
      'updateCheck',
      'vapidPublicKey',
      'vapidPrivateKey',
      'vapidEmail',
      'voice',
      'apps',
    ] as const) {
      expect(applied[field]).toEqual(candidate[field]);
    }
    expect(applied.port).toBe(original.port);
    expect(applied.managerRoot).toBe(original.managerRoot);
  });

  it('applies and clears the recap model override on a Settings save', async () => {
    const config = runtime();
    await config.putFile(path, JSON.stringify({ ...initial, recapModel: { provider: 'catalog', modelId: 'org/small' } }));
    expect(config.snapshot().recapModel).toBe('catalog/org/small');

    await config.putFile(path, JSON.stringify({ ...initial, recapModel: 'catalog/other' }));
    expect(config.snapshot().recapModel).toBe('catalog/other');

    await config.putFile(path, JSON.stringify(initial));
    expect(config.snapshot().recapModel).toBeUndefined();
  });

  it('keeps active VAPID keys when a reload omits one or both keys', async () => {
    const original: PimoteConfig = {
      ...initial,
      vapidPublicKey: 'active-public',
      vapidPrivateKey: 'active-private',
      vapidEmail: 'old@example.com',
    };
    const config = new ConfigRuntime({ configPath: path, config: original });
    await config.putFile(path, JSON.stringify({ ...initial, vapidPublicKey: 'only-public', vapidEmail: 'new@example.com' }));
    const applied = config.snapshot();
    expect(applied.vapidPublicKey).toBe('active-public');
    expect(applied.vapidPrivateKey).toBe('active-private');
    expect(applied.vapidEmail).toBe('new@example.com');
  });

  it('updates dynamic voice and apps capabilities on reload', async () => {
    const config = runtime();
    expect(config.capabilities()).toEqual({ type: 'server_capabilities', voice: false, apps: false, tagSnippets: [] });

    await config.putFile(
      path,
      JSON.stringify({
        ...initial,
        voice: { speechmuxSignalUrl: 'wss://signal.test', speechmuxLlmWsUrl: 'ws://llm.test' },
        apps: { publicUrlTemplate: 'https://{slug}.apps.test', caddyAdminUrl: 'http://127.0.0.1:2019', caddyListen: ':8080', caddyServerName: 'pimote_apps' },
      }),
    );
    expect(config.capabilities()).toEqual({ type: 'server_capabilities', voice: true, apps: true, tagSnippets: [] });

    await config.putFile(path, JSON.stringify(initial));
    expect(config.capabilities()).toEqual({ type: 'server_capabilities', voice: false, apps: false, tagSnippets: [] });
  });

  it('hot-reloads external edits via watcher, notifies listeners once per real change, and ignores invalid disk edits', async () => {
    let triggerWatch: (() => void) | undefined;
    let closed = false;
    const config = new ConfigRuntime({
      configPath: path,
      config: initial,
      reader: {
        read: (target) => readFile(target, 'utf8'),
        watch: (_target, listener) => {
          triggerWatch = listener;
          return () => {
            closed = true;
          };
        },
      },
    });

    const events: Array<{ previousRoots: Array<string>; currentRoots: Array<string> }> = [];
    config.onChange(({ previous, current }) => {
      events.push({ previousRoots: previous.roots, currentRoots: current.roots });
    });

    await config.startWatching();
    expect(triggerWatch).toBeDefined();

    // Valid external edit
    await writeFile(path, JSON.stringify({ ...initial, roots: ['/roots', '/more'], appName: 'HotPimote' }));
    const reloaded = await config.reloadFromDisk();
    expect(reloaded?.roots).toEqual(['/roots', '/more']);
    expect(config.snapshot().appName).toBe('HotPimote');
    expect(events).toEqual([{ previousRoots: ['/roots'], currentRoots: ['/roots', '/more'] }]);

    // Duplicate reload with identical contents is a no-op
    await config.reloadFromDisk();
    expect(events).toHaveLength(1);

    // Invalid external edit preserves last-known-good config
    await writeFile(path, '{ not valid json');
    expect(await config.reloadFromDisk()).toBeNull();
    expect(config.snapshot().roots).toEqual(['/roots', '/more']);
    expect(config.snapshot().appName).toBe('HotPimote');
    expect(events).toHaveLength(1);

    config.close();
    expect(closed).toBe(true);
  });

  it('supplies new consumer policies without changing captured session, voice, or buffer policies', async () => {
    const config = runtime();
    const voicePolicy = () => {
      const value = config.snapshot();
      return { interpreter: value.defaultInterpreterModel };
    };
    const existingVoice = voicePolicy();
    const existingBufferSize = config.snapshot().bufferSize;
    const next = {
      ...initial,
      defaultInterpreterModel: 'new-interpreter',
      bufferSize: 200,
      idleTimeout: 2000,
    };
    await config.putFile(path, JSON.stringify(next));
    expect(voicePolicy()).toEqual({ interpreter: 'new-interpreter' });
    expect(existingVoice).toEqual({ interpreter: undefined });
    expect(config.snapshot().bufferSize).toBe(200);
    expect(existingBufferSize).toBe(100);
    const idleAt = 1500;
    expect(idleAt >= config.snapshot().idleTimeout).toBe(false);
  });

  it('identifies the native target through symlinks without treating Pi or third-party settings as native', async () => {
    const alias = join(dir, 'alias.json');
    await symlink(path, alias);
    const config = runtime();
    expect(await config.isNativeConfig(alias)).toBe(true);
    expect(await config.isNativeConfig(join(dir, 'pi/settings.json'))).toBe(false);
    expect(await config.isNativeConfig(join(dir, 'third-party.json'))).toBe(false);
  });

  it('writes and reloads native config even when it contains the retired tagSnippets key', async () => {
    const config = runtime();
    const content = JSON.stringify({ ...initial, tagSnippets: ['purpose', null], settingsFiles: ['extra.md'] });
    await config.putFile(path, content);
    expect(await readFile(path, 'utf8')).toBe(content);
    expect(config.capabilities().tagSnippets).toEqual([]);
    expect(config.snapshot().settingsFiles).toEqual(['extra.md']);
  });

  it('retains generic last-write-wins writes for non-native files without config validation or reload', async () => {
    const config = runtime();
    const ordinary = join(dir, 'settings.json');
    await config.putFile(ordinary, 'not JSON');
    await config.putFile(ordinary, 'last contents');
    expect(await readFile(ordinary, 'utf8')).toBe('last contents');
    expect(config.snapshot().roots).toEqual(initial.roots);
  });
});
