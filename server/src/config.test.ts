import { beforeEach, describe, expect, it, vi } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';

const fs = vi.hoisted(() => ({
  readFile: vi.fn(),
  writeFile: vi.fn(),
  mkdir: vi.fn(),
  rename: vi.fn(),
}));
const webpush = vi.hoisted(() => ({
  generateVAPIDKeys: vi.fn(() => ({ publicKey: 'generated-public', privateKey: 'generated-private' })),
}));

vi.mock('node:fs/promises', () => fs);
vi.mock('web-push', () => webpush);

import { CONFIG_PATH, ensureVapidKeys, loadConfig, managerRootPlacementError, parseConfig } from './config.js';
import type { PimoteConfig } from './config.js';
import { PIMOTE_STATE_DIR } from './paths.js';

function configJson(fields: Record<string, unknown>): string {
  return JSON.stringify({ roots: ['/workspace'], ...fields });
}

it('accepts session completion criteria and rejects unusable overrides', () => {
  const sessionDoneCriteria = 'Finish the acceptance run.';
  expect(parseConfig(configJson({ sessionDoneCriteria })).sessionDoneCriteria).toBe(sessionDoneCriteria);
  for (const invalid of [null, false, 5, {}, '   ']) {
    expect(() => parseConfig(configJson({ sessionDoneCriteria: invalid }))).toThrow(/sessionDoneCriteria/);
  }
});

describe('loadConfig — voice model references', () => {
  beforeEach(() => {
    fs.readFile.mockReset();
  });

  it.each(['', 'provider/custom model', 'provider/model:low'])('preserves the interpreter reference %j verbatim', async (value) => {
    fs.readFile.mockResolvedValue(configJson({ defaultInterpreterModel: value }));

    await expect(loadConfig()).resolves.toMatchObject({
      defaultInterpreterModel: value,
    });
  });

  it('normalizes an object interpreter reference to a provider/model slug', async () => {
    fs.readFile.mockResolvedValue(configJson({ defaultInterpreterModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' } }));

    await expect(loadConfig()).resolves.toMatchObject({
      defaultInterpreterModel: 'anthropic/claude-sonnet-4-5',
    });
  });

  it('ignores the retired worker model setting in existing configurations', async () => {
    fs.readFile.mockResolvedValue(configJson({ defaultWorkerModel: 'custom/worker' }));

    expect(await loadConfig()).not.toHaveProperty('defaultWorkerModel');
  });

  it('leaves a missing interpreter reference undefined', async () => {
    fs.readFile.mockResolvedValue(configJson({}));

    await expect(loadConfig()).resolves.toMatchObject({
      defaultInterpreterModel: undefined,
    });
  });

  it.each([
    ['null', null],
    ['an array', ['anthropic', 'claude-sonnet-4-5']],
    ['an empty object', {}],
    ['a missing provider', { modelId: 'claude-sonnet-4-5' }],
    ['a missing model ID', { provider: 'anthropic' }],
    ['an empty provider', { provider: '', modelId: 'claude-sonnet-4-5' }],
    ['an empty model ID', { provider: 'anthropic', modelId: '' }],
    ['a non-string provider', { provider: 7, modelId: 'claude-sonnet-4-5' }],
    ['a non-string model ID', { provider: 'anthropic', modelId: 7 }],
    ['a number', 7],
  ])('maps %s to an absent interpreter model', async (_label, value) => {
    fs.readFile.mockResolvedValue(configJson({ defaultInterpreterModel: value }));

    await expect(loadConfig()).resolves.toMatchObject({
      defaultInterpreterModel: undefined,
    });
  });
});

describe('ensureVapidKeys', () => {
  beforeEach(() => {
    fs.readFile.mockReset();
    fs.writeFile.mockReset();
    fs.mkdir.mockReset();
    fs.rename.mockReset();
    webpush.generateVAPIDKeys.mockClear();
  });

  it('retains raw object model references when persisting generated keys', async () => {
    const raw = configJson({
      defaultInterpreterModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      defaultWorkerModel: 'custom/worker',
    });
    fs.readFile.mockResolvedValue(raw);

    const config: PimoteConfig = {
      roots: ['/workspace'],
      managerRoot: '/workspace/manager',
      idleTimeout: 1,
      bufferSize: 1,
      port: 3000,
    };

    await ensureVapidKeys(config);

    const serialized = fs.writeFile.mock.calls[0]?.[1] as string;
    expect(JSON.parse(serialized)).toMatchObject({
      defaultInterpreterModel: { provider: 'anthropic', modelId: 'claude-sonnet-4-5' },
      defaultWorkerModel: 'custom/worker',
      vapidPublicKey: 'generated-public',
      vapidPrivateKey: 'generated-private',
    });
  });
});

describe('loadConfig — managerRoot', () => {
  beforeEach(() => {
    fs.readFile.mockReset();
  });

  it('defaults to the state-local manager directory when managerRoot is absent', async () => {
    fs.readFile.mockResolvedValue(configJson({}));

    await expect(loadConfig()).resolves.toMatchObject({ managerRoot: join(PIMOTE_STATE_DIR, 'manager') });
  });

  it('expands a bare tilde to the home directory', async () => {
    fs.readFile.mockResolvedValue(configJson({ managerRoot: '~' }));

    await expect(loadConfig()).resolves.toMatchObject({ managerRoot: homedir() });
  });

  it('expands a leading ~/ path to the home directory', async () => {
    fs.readFile.mockResolvedValue(configJson({ managerRoot: '~/manager' }));

    await expect(loadConfig()).resolves.toMatchObject({ managerRoot: join(homedir(), 'manager') });
  });

  it('keeps an explicit absolute path unchanged', async () => {
    fs.readFile.mockResolvedValue(configJson({ managerRoot: '/srv/pimote/manager' }));

    await expect(loadConfig()).resolves.toMatchObject({ managerRoot: '/srv/pimote/manager' });
  });

  it.each([
    ['a number', 42],
    ['null', null],
    ['a boolean', true],
    ['an array', ['/srv/manager']],
    ['an object', { path: '/srv/manager' }],
    ['an empty string', ''],
  ])('rejects managerRoot when it is %s', async (_label, value) => {
    fs.readFile.mockResolvedValue(configJson({ managerRoot: value }));

    await expect(loadConfig()).rejects.toThrow(`Config "managerRoot" must be a non-empty string in ${CONFIG_PATH}`);
  });
});

describe('loadConfig — roots behavior is unchanged', () => {
  beforeEach(() => {
    fs.readFile.mockReset();
  });

  it('passes root strings through verbatim without tilde expansion', async () => {
    fs.readFile.mockResolvedValue(configJson({ roots: ['~/projects', '/abs/work'], managerRoot: '/srv/manager' }));

    const config = await loadConfig();
    expect(config.roots).toEqual(['~/projects', '/abs/work']);
    expect(config.managerRoot).toBe('/srv/manager');
  });

  it('keeps the existing roots validation error and its precedence over managerRoot', async () => {
    fs.readFile.mockResolvedValue(JSON.stringify({ roots: [], managerRoot: 42 }));

    await expect(loadConfig()).rejects.toThrow(`Config "roots" must be a non-empty array of strings in ${CONFIG_PATH}`);
  });

  it('still rejects non-string roots members', async () => {
    fs.readFile.mockResolvedValue(JSON.stringify({ roots: ['/ok', 7], managerRoot: '~' }));

    await expect(loadConfig()).rejects.toThrow(`Config "roots" must be a non-empty array of strings in ${CONFIG_PATH}`);
  });

  it('still requires roots even when managerRoot is valid', async () => {
    fs.readFile.mockResolvedValue(JSON.stringify({ managerRoot: '~' }));

    await expect(loadConfig()).rejects.toThrow(`Config "roots" must be a non-empty array of strings in ${CONFIG_PATH}`);
  });
});

describe('personaExtensions', () => {
  it('resolves paths from the config directory or home and preserves absolute paths', () => {
    const configPath = '/config/pimote/config.json';
    const paths = ['extensions/notes.ts', '~/tools/report.ts', '/opt/pi/review.ts'];

    expect(parseConfig(configJson({ personaExtensions: paths }), configPath, '/home/user').personaExtensions).toEqual([
      '/config/pimote/extensions/notes.ts',
      '/home/user/tools/report.ts',
      '/opt/pi/review.ts',
    ]);
  });
});

describe('Agent settings', () => {
  it('resolves endpoint and key files outside workspaces and rejects inline secrets', () => {
    const embedding = { model: 'llama', dimensions: 384, apiKeyFile: '~/secret', endpointFile: 'service/url' };
    const config = parseConfig(configJson({ agents: { embedding } }), '/config/pimote/config.json', '/home/user');
    expect(config.agents?.embedding).toEqual({ ...embedding, apiKeyFile: '/home/user/secret', endpointFile: '/config/pimote/service/url' });
    expect(() => parseConfig(configJson({ agents: { embedding: { ...embedding, apiKey: 'not-allowed' } } }))).toThrow(/agents/);
    expect(() => parseConfig(configJson({ agents: { memoryModel: 'without-provider' } }))).toThrow(/memoryModel/);
  });
});

describe('managerRootPlacementError', () => {
  const home = '/home/user';

  it('accepts a manager root away from the home tree, including one nested in a scan root', () => {
    expect(managerRootPlacementError('/srv/pimote/manager', home)).toBeNull();
    expect(managerRootPlacementError('/srv/work/manager', home)).toBeNull();
    expect(managerRootPlacementError('/srv/work', home)).toBeNull();
  });

  it('rejects the home directory as manager root', () => {
    expect(managerRootPlacementError(home, home)).toMatch(/must not be or contain the home directory/);
  });

  it('rejects an ancestor of the home directory', () => {
    expect(managerRootPlacementError('/home', home)).toMatch(/must not be or contain the home directory/);
  });

  it('does not mistake a sibling sharing only the prefix for containment', () => {
    expect(managerRootPlacementError('/home/user-2', home)).toBeNull();
  });
});
