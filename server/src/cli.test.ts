import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';

let tempDir: string;
let originalXdgConfigHome: string | undefined;
let originalXdgStateHome: string | undefined;

async function loadCliModule() {
  vi.resetModules();
  return import('./cli.js');
}

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pimote-cli-test-'));
  originalXdgConfigHome = process.env.XDG_CONFIG_HOME;
  originalXdgStateHome = process.env.XDG_STATE_HOME;
  process.env.XDG_CONFIG_HOME = join(tempDir, 'config');
  process.env.XDG_STATE_HOME = join(tempDir, 'state');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(async () => {
  if (originalXdgConfigHome === undefined) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = originalXdgConfigHome;
  }

  if (originalXdgStateHome === undefined) {
    delete process.env.XDG_STATE_HOME;
  } else {
    process.env.XDG_STATE_HOME = originalXdgStateHome;
  }

  vi.restoreAllMocks();
  await rm(tempDir, { recursive: true, force: true });
});

describe('cli parseArgs', () => {
  it('accepts --server as an alias for start, preserving overrides', async () => {
    const cli = await loadCliModule();
    expect(cli.parseArgs(['--server', '--loopback', '--port', '4321'])).toEqual(cli.parseArgs(['start', '--loopback', '--port', '4321']));
  });

  it('parses init options with repeatable roots and port', async () => {
    const cli = await loadCliModule();

    expect(cli.parseArgs(['init', '--root', '~/projects', '--root', '/tmp', '--port', '3001'])).toEqual({
      command: 'init',
      roots: ['~/projects', '/tmp'],
      port: 3001,
    });
  });

  it('reports invalid port values', async () => {
    const cli = await loadCliModule();

    expect(cli.parseArgs(['--port', 'abc'])).toEqual({
      command: 'start',
      roots: [],
      port: undefined,
      error: 'Invalid port: abc',
    });
  });
});

describe('cli config initialization', () => {
  it('writes config non-interactively from CLI args and preserves unrelated settings', async () => {
    const scanRoot = join(tempDir, 'projects');
    const configDir = join(tempDir, 'config', 'pimote');
    const configPath = join(configDir, 'config.json');
    await mkdir(scanRoot, { recursive: true });
    await mkdir(configDir, { recursive: true });
    await writeFile(configPath, JSON.stringify({ bufferSize: 42 }, null, 2));

    const cli = await loadCliModule();
    await cli.initializeConfig({ command: 'init', cliPort: 3456, cliRoots: [scanRoot] });

    const written = JSON.parse(await readFile(configPath, 'utf8'));
    expect(written).toEqual({
      bufferSize: 42,
      roots: [scanRoot],
      port: 3456,
    });
  });

  it.each([
    'user-profiles.json',
    'rotation.json',
    'session-metadata.json',
    'push-subscriptions.json',
    'apps.json',
    'app-gateways.json',
    'projects/registry.json',
    'manager/AGENTS.md',
    'tasks/records/task.json',
    'static-host/session.json',
    'file-downloads/session.json',
    'session-change-history/session.jsonl',
  ])('refuses automatic desktop setup over existing %s without the original config', async (entry) => {
    const config = join(tempDir, 'config', 'pimote', 'config.json');
    const state = join(tempDir, 'state', 'pimote');
    const file = join(state, entry);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{}');

    const cli = await loadCliModule();
    const start = cli.ensureConfigForStart({ command: 'start', roots: [] }, true);
    await expect(start).rejects.toThrow(config);
    await expect(start).rejects.toThrow(state);
    await expect(start).rejects.toThrow(/restore/i);
    await expect(readFile(config)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(readFile(join(state, 'onboarding.pending'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(file, 'utf8')).toBe('{}');
  });

  it('allows desktop setup with only instance files, desktop preferences and empty stores', async () => {
    const state = join(tempDir, 'state', 'pimote');
    await mkdir(join(state, 'static-host'), { recursive: true });
    for (const entry of ['server.lock.sqlite', 'desktop.lock.sqlite', 'desktop.instance.json', 'skip-local-stop-warning']) {
      await writeFile(join(state, entry), '');
    }
    const cli = await loadCliModule();
    const result = await cli.ensureConfigForStart({ command: 'start', roots: [] }, true);
    expect(JSON.parse(await readFile(result.configPath, 'utf8')).roots).toEqual([]);
  });

  it('auto-creates missing config before start when roots and port are provided', async () => {
    const scanRoot = join(tempDir, 'workspace-root');
    const expectedConfigPath = join(tempDir, 'config', 'pimote', 'config.json');
    await mkdir(scanRoot, { recursive: true });

    const cli = await loadCliModule();
    const result = await cli.ensureConfigForStart({ command: 'start', roots: [scanRoot], port: 4567 });

    expect(result).toEqual({
      created: true,
      configPath: expectedConfigPath,
      port: 4567,
    });

    const written = JSON.parse(await readFile(expectedConfigPath, 'utf8'));
    expect(written).toEqual({
      roots: [scanRoot],
      port: 4567,
    });
  });
});
