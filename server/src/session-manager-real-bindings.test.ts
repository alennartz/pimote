import { describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type * as PiCodingAgent from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from './config.js';
import { ConfigRuntime } from './config-runtime.js';
import type { PushNotificationService } from './push-notification.js';

const modelRuntime = new Proxy(
  {
    getAvailable: async () => [],
    getAvailableSnapshot: () => [],
    getAllAvailable: async () => [],
    getModels: () => [],
    getAllModels: () => [],
    getError: () => undefined,
    hasConfiguredAuth: () => false,
  },
  {
    get(target, property) {
      if (property === 'then') {
        return undefined;
      }
      if (property in target) {
        return target[property];
      }
      return (..._args: Array<unknown>) => undefined;
    },
  },
) as unknown as ModelRuntime;

vi.mock('./git-branch.js', () => ({ getGitBranch: vi.fn(async () => null) }));
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => {
  const actual = await importOriginal<typeof PiCodingAgent>();
  return {
    ...actual,
    ModelRuntime: { create: vi.fn(async () => modelRuntime) },
  };
});

import { PimoteSessionManager } from './session-manager.js';

const config: PimoteConfig = {
  roots: [],
  managerRoot: '/tmp/pimote-real-bindings-manager',
  idleTimeout: 300_000,
  bufferSize: 100,
  port: 0,
};
const push = { notify: vi.fn(async () => {}) } as unknown as PushNotificationService;

function toolExtension(name: string): string {
  return `export default function (pi) {
    pi.registerTool({
      name: '${name}',
      label: '${name}',
      description: 'Report readiness',
      parameters: { type: 'object', properties: {} },
      execute: async () => ({ content: [{ type: 'text', text: 'Ready' }] }),
    });
  }`;
}

it('loads extra Pi extensions only in persona folders and applies config changes to replacement sessions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pimote-persona-extensions-'));
  const persona = join(root, 'persona');
  const code = join(persona, 'code');
  const agentDir = join(root, 'agent');
  const configPath = join(root, 'config.json');
  const nativeConfig = { ...config, roots: [root] };
  const configRuntime = new ConfigRuntime({ configPath, config: nativeConfig });
  vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
  try {
    await mkdir(join(code, '.git'), { recursive: true });
    await mkdir(agentDir);
    await writeFile(join(persona, 'AGENTS.md'), '---\nkind: persona\n---\n');
    await writeFile(join(root, 'extra.mjs'), toolExtension('persona_probe'));
    await writeFile(join(agentDir, 'ordinary.mjs'), toolExtension('ordinary_probe'));
    await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ extensions: ['./ordinary.mjs'] }));
    await configRuntime.putFile(configPath, JSON.stringify({ ...nativeConfig, personaExtensions: ['./extra.mjs'] }));

    const manager = await PimoteSessionManager.create(nativeConfig, push, { configSupplier: () => configRuntime.snapshot() });
    try {
      const personaSlot = manager.getSlot(await manager.openSession(persona))!;
      const codeSlot = manager.getSlot(await manager.openSession(code))!;
      expect(personaSlot.session.getToolDefinition('persona_probe')).toBeDefined();
      expect(codeSlot.session.getToolDefinition('persona_probe')).toBeUndefined();
      for (const slot of [personaSlot, codeSlot]) {
        expect(slot.session.getToolDefinition('ordinary_probe')).toBeDefined();
      }

      await configRuntime.putFile(configPath, JSON.stringify(nativeConfig));
      expect(personaSlot.session.getToolDefinition('persona_probe')).toBeDefined();
      await personaSlot.runtime.newSession();
      expect(personaSlot.session.getToolDefinition('persona_probe')).toBeUndefined();
    } finally {
      await manager.dispose();
    }
  } finally {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  }
});

describe('real SDK manager extension startup', () => {
  it('runs session_start and resource discovery before an unobserved open, once per runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pimote-real-bindings-'));
    let starts = 0;
    let discoveries = 0;
    const probe: ExtensionFactory = (pi) => {
      pi.on('resources_discover', () => {
        discoveries++;
        return {};
      });
      pi.on('session_start', () => {
        starts++;
      });
    };

    const manager = await PimoteSessionManager.create(config, push, { staticHostFactory: probe });
    try {
      const id = await manager.openSession(root);
      expect(starts).toBe(1);
      expect(discoveries).toBe(1);
      expect(manager.getSlot(id)?.sessionState.extensionsBound).toBe(true);
      await manager.attachObserver(id, {
        clientId: 'real-test-client',
        ws: { readyState: 1, send: vi.fn() },
        cursor: 0,
        onSessionReset: null,
      });
      expect(starts).toBe(1);

      const slot = manager.getSlot(id)!;
      await slot.runtime.newSession();
      expect(starts).toBe(2);
      expect(discoveries).toBe(2);
      expect(slot.sessionState.extensionsBound).toBe(true);
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
