import { describe, expect, it, vi } from 'vitest';
import { access, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as installation from './installation.js';
import { createManagerExtension } from './manager/extension.js';
import type { ManagerToolContext } from './manager/types.js';
import { createPimoteDocsExtension, PIMOTE_DOCS_SECTION, pimoteDocsSection } from './pimote-docs/index.js';
import { stripVTControlCharacters } from 'node:util';
import { SessionManager as PiSessionManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, ModelRuntime } from '@earendil-works/pi-coding-agent';
import type * as PiCodingAgent from '@earendil-works/pi-coding-agent';
import type { PimoteConfig } from './config.js';
import { ConfigRuntime } from './config-runtime.js';
import { CHAT_POST, stagedChatPosts } from './session-chat-posts.js';
import { archiveSessionRecord } from './session-archive.js';
import { FileSessionMetadataStore } from './session-metadata.js';
import { SESSION_IDLE_MARKER } from './session-resume.js';
import { SessionRecords, resolveSessionAcrossWorkspaces } from './session-records.js';
import type { PushNotificationService } from './push-notification.js';

const modelRuntime = new Proxy(
  {
    getAvailable: async () => [],
    getAvailableSnapshot: () => [],
    getAllAvailable: async () => [],
    getModels: () => [],
    getAllModels: () => [],
    getProviders: () => [],
    dispose: async () => undefined,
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

it('loads extra Pi extensions only in personas and applies config changes to replacement sessions', async () => {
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

describe('managed task sessions with the real SDK', () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'pimote-task-session-'));
    const primary = join(root, 'repos', 'project');
    const task = join(root, 'storage', 'project');
    const agentDir = join(root, 'agent');
    vi.stubEnv('PI_CODING_AGENT_DIR', agentDir);
    for (const [dir, instructions] of [
      [agentDir, 'Global instructions'],
      [join(root, 'repos'), 'Shared project policies'],
      [primary, 'Primary-only instructions'],
      [join(root, 'storage'), 'Storage-only instructions'],
      [task, 'Task revision instructions'],
    ]) {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, 'AGENTS.md'), instructions);
    }
    const access = { busy: false, archived: false, valid: true, openings: 0 };
    const starts: Array<{ cwd: string; protected: boolean }> = [];
    const createManager = () =>
      PimoteSessionManager.create(config, push, {
        taskWorkspaces: {
          primaryFor: (cwd) => (cwd === task && !access.archived ? primary : undefined),
          beginOpen(cwd) {
            if (cwd !== task) {
              return () => {};
            }
            if (access.busy || access.archived) {
              throw new Error('Task is busy or archived');
            }
            access.openings++;
            return () => {
              access.openings--;
            };
          },
          async verify(cwd) {
            if (cwd === task && !access.valid) {
              throw new Error('Checkout replaced');
            }
          },
        },
        staticHostFactory: (pi) => {
          pi.on('session_start', (_event, ctx) => {
            starts.push({ cwd: ctx.cwd, protected: access.openings > 0 });
          });
        },
      });
    return { root, primary, task, access, starts, createManager };
  }

  it('loads global, primary ancestors and the actual task revision across reload, replacement and cold resume', async () => {
    const { root, primary, task, access, starts, createManager } = await setup();
    const manager = await createManager();
    const restarted = await createManager();
    try {
      await manager.openSession(primary);
      const slot = manager.getSlot(await manager.openSession(task))!;
      const instructions = () => slot.session.resourceLoader.getAgentsFiles().agentsFiles.map((file) => file.content);
      expect(instructions()).toEqual(['Global instructions', 'Shared project policies', 'Task revision instructions']);
      await writeFile(join(task, 'AGENTS.md'), 'Revised instructions');
      await slot.session.reload();
      expect(instructions()).toEqual(['Global instructions', 'Shared project policies', 'Revised instructions']);
      await slot.runtime.newSession();
      expect(instructions()).toEqual(['Global instructions', 'Shared project policies', 'Revised instructions']);
      expect(starts.find((start) => start.cwd === task)?.protected).toBe(true);
      expect(access.openings).toBe(0);
      const { sessionId, sessionManager } = slot.session;
      sessionManager.appendMessage({ role: 'user', content: 'Keep my history', timestamp: Date.now() });
      sessionManager.appendCustomEntry(SESSION_IDLE_MARKER);
      await manager.closeSession(sessionId);
      await rm(task, { recursive: true });
      access.archived = true;
      const records = new SessionRecords();
      const record = await resolveSessionAcrossWorkspaces(records, [primary, task], config.managerRoot, sessionId);
      expect(record?.workspacePath).toBe(task);
      expect((await records.listSessionRecords(task))[0]?.firstMessage).toBe('Keep my history');
      await expect(restarted.openSession(task, record!.sessionFilePath)).rejects.toThrow(/archived/);
      access.archived = false;
      await mkdir(task);
      await writeFile(join(task, 'AGENTS.md'), 'Restored instructions');
      const resume = () => restarted.openSession(task, record!.sessionFilePath);
      await expect(Promise.all([resume(), resume()])).resolves.toEqual([sessionId, sessionId]);
      expect(restarted.getAllSessions()).toHaveLength(1);
      expect(restarted.getSlot(sessionId)?.session.systemPrompt).toContain('Restored instructions');
      expect(starts.at(-1)).toEqual({ cwd: task, protected: true });
      expect(access.openings).toBe(0);
    } finally {
      await manager.dispose();
      await restarted.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('keeps untouched task sessions discoverable across a close without creating files for blank primary sessions', async () => {
    const { root, primary, task, createManager } = await setup();
    const manager = await createManager();
    try {
      await manager.openSession(primary);
      const id = await manager.openSession(task);
      await manager.closeSession(id);
      const records = new SessionRecords();
      expect((await records.listSessionRecords(task)).map((session) => session.id)).toEqual([id]);
      expect(await records.listSessionRecords(primary)).toEqual([]);
      await expect(manager.openSession(task, await records.resolveSessionPath(task, id))).resolves.toBe(id);
    } finally {
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not accept a Pi path alias or a foreign session file as a task workspace session', async () => {
    const { root, primary, task, access, createManager } = await setup();
    const manager = await createManager();
    try {
      await expect(manager.openSession(pathToFileURL(task).href)).rejects.toThrow();
      const custom = PiSessionManager.create(task, join(root, 'custom'));
      custom.appendCustomEntry(SESSION_IDLE_MARKER, {}, { persist: true });
      await expect(manager.openSession(task, custom.getSessionFile())).rejects.toThrow();
      const slot = manager.getSlot(await manager.openSession(primary))!;
      slot.session.sessionManager.appendCustomEntry(SESSION_IDLE_MARKER, {}, { persist: true });
      await expect(slot.runtime.switchSession(slot.session.sessionFile!, { cwdOverride: task })).rejects.toThrow();
      expect(manager.getAllSessions().some((live) => live.workspacePath === task)).toBe(false);
      expect(access.openings).toBe(0);
    } finally {
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('archives a running shell command with its cancellation recorded in the saved session', async () => {
    const { root, task, createManager } = await setup();
    const manager = await createManager();
    try {
      const id = await manager.openSession(task);
      const slot = manager.getSlot(id)!;
      const file = slot.session.sessionFile!;
      const metadata = new FileSessionMetadataStore(join(root, 'metadata.json'));
      const command = slot.sessionSurface!.dispatch({ type: 'bash', command: 'sleep 20' });
      await vi.waitFor(() => expect(slot.session.isBashRunning).toBe(true));
      expect(manager.canArchive(slot)).toBe(false);
      await manager.withSessionOperation(id, () =>
        archiveSessionRecord(file, metadata, {
          slot,
          abort: true,
          close: () => manager.closeSession(id),
        }),
      );
      expect(manager.getSlot(id)).toBeNull();
      expect(metadata.isArchived(file)).toBe(true);
      await expect(command).resolves.toMatchObject({ result: { cancelled: true } });
      expect(PiSessionManager.open(file).getBranch()).toContainEqual(
        expect.objectContaining({ type: 'message', message: expect.objectContaining({ role: 'bashExecution', cancelled: true }) }),
      );
    } finally {
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('does not re-stage a delivered chat post when forking its user message back to the composer', async () => {
    const { root, primary, createManager } = await setup();
    const manager = await createManager();
    try {
      const slot = manager.getSlot(await manager.openSession(primary))!;
      const source = slot.session.sessionManager;
      const submission = { id: 'post', username: 'Alice' };
      const post = source.appendCustomEntry(CHAT_POST, { submission, message: 'Try again', delivery: 'nextTurn', timestamp: 1 }, { persist: true });
      const user = source.appendMessage({ role: 'user', content: 'Try again', timestamp: 2 }, submission);
      const fork = await manager.forkSession(slot, user, primary);
      if (fork.cancelled) {
        throw new Error('Fork cancelled');
      }
      expect(fork.selectedText).toBe('Try again');
      expect(stagedChatPosts(manager.getSlot(fork.sessionId)!.session.sessionManager.getBranch())).toEqual([]);
      expect(slot.sessionSurface!.history.actionTarget(post)).toBe(user);
    } finally {
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('refuses busy, invalid and redirected task opens and forks without leaking an opening lease', async () => {
    const { root, primary, task, access, createManager } = await setup();
    const manager = await createManager();
    try {
      const slot = manager.getSlot(await manager.openSession(primary))!;
      const entry = slot.session.sessionManager.appendMessage({ role: 'user', content: 'Fork me', timestamp: Date.now() });
      slot.session.sessionManager.appendCustomEntry(SESSION_IDLE_MARKER);
      access.busy = true;
      await expect(manager.openSession(task)).rejects.toThrow(/busy/);
      await expect(manager.forkSession(slot, entry, task)).rejects.toThrow(/busy/);
      access.busy = false;
      access.valid = false;
      await expect(manager.openSession(task)).rejects.toThrow(/replaced/);
      expect(access.openings).toBe(0);
      access.valid = true;
      const file = slot.session.sessionFile!;
      await expect(manager.openSession(task, file)).rejects.toThrow();
      await manager.closeSession(slot.session.sessionId);
      await expect(manager.openSession(task, file)).rejects.toThrow();
      expect(manager.getAllSessions()).toHaveLength(0);
      expect(access.openings).toBe(0);
    } finally {
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe('real SDK manager extension startup', () => {
  it('blocks competing slot runtime operations until the replacement callback finishes', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pimote-real-bindings-'));
    const manager = await PimoteSessionManager.create(config, push);
    const callbackEntered = Promise.withResolvers<void>();
    const callback = Promise.withResolvers<void>();
    let replacement: Promise<{ cancelled: boolean }> | undefined;
    try {
      const id = await manager.openSession(root);
      const slot = manager.getSlot(id)!;
      const previousSession = slot.session;
      replacement = slot.runtime.newSession({
        withSession: () => {
          callbackEntered.resolve();
          return callback.promise;
        },
      });
      await Promise.race([
        callbackEntered.promise,
        replacement.then(() => {
          throw new Error('Replacement finished without waiting for withSession');
        }),
      ]);

      const session = slot.session;
      expect(session).not.toBe(previousSession);
      const entry = session.sessionManager.appendMessage({ role: 'user', content: 'Keep this turn', timestamp: Date.now() });
      await Promise.all([
        expect(slot.runtime.fork(entry)).rejects.toThrow('session_reset_in_progress'),
        expect(slot.runtime.switchSession(session.sessionFile!)).rejects.toThrow('session_reset_in_progress'),
        expect(slot.runtime.importFromJsonl(session.sessionFile!)).rejects.toThrow('session_reset_in_progress'),
        expect(slot.runtime.dispose()).rejects.toThrow('session_reset_in_progress'),
      ]);

      callback.resolve();
      await expect(replacement).resolves.toEqual({ cancelled: false });
      expect(manager.getSlot(session.sessionId)?.session).toBe(session);
      await manager.closeSession(session.sessionId);
      expect(manager.getSlot(session.sessionId)).toBeNull();
    } finally {
      callback.resolve();
      await replacement?.catch(() => {});
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });

  it.each(['npm', 'portable'] as const)('offers %s setup only at the Manager root, even before scan roots exist', async (distribution) => {
    const root = await mkdtemp(join(tmpdir(), 'pimote-manager-onboarding-'));
    const managerRoot = join(root, 'manager');
    const other = join(root, 'other');
    const nativeConfig = { ...config, roots: [], managerRoot };
    vi.stubEnv('PI_CODING_AGENT_DIR', join(root, 'agent'));
    const manager = await PimoteSessionManager.create(nativeConfig, push, {
      pimoteDocsFactory: createPimoteDocsExtension(),
      managerExtensionFactory: createManagerExtension({ config: nativeConfig } as ManagerToolContext),
    });
    try {
      vi.spyOn(installation, 'installationInfo').mockReturnValue({
        distribution,
        version: '1.2.3',
        runtime: distribution === 'npm' ? 'node' : 'bun',
        mode: distribution === 'npm' ? 'server' : 'desktop',
        launcher: distribution === 'npm' ? null : '/Applications/pimote',
      });
      for (const path of [managerRoot, other]) {
        await mkdir(path);
        await writeFile(join(path, 'AGENTS.md'), '---\nkind: persona\nname: manager\n---\nMy own instructions.');
      }
      async function docs(path: string) {
        const { session } = manager.getSlot(await manager.openSession(path))!;
        expect(session.systemPrompt).toContain('My own instructions.');
        expect(Boolean(session.getToolDefinition('pimote_find_workspaces'))).toBe(path === managerRoot);
        const result = await session.extensionRunner.emitBeforeAgentStart({ messageType: 'user', prompt: 'Help me get started with Pimote.' }, { cwd: path });
        return result.systemPromptOptions.sections[PIMOTE_DOCS_SECTION];
      }
      const ordinary = await docs(other);
      const guidance = await docs(managerRoot);
      const shipped = fileURLToPath(new URL('../../docs/shipped/', import.meta.url));
      expect(ordinary).toBe(pimoteDocsSection());
      expect(guidance).toContain(ordinary);
      for (const guide of ['onboarding.md', 'updates.md']) {
        expect(guidance).toContain(join(shipped, guide));
        await access(join(shipped, guide));
      }
      expect(guidance).toContain('my-pi');
      expect(guidance).toContain(distribution);
      expect(guidance).toContain('1.2.3');
      if (distribution === 'npm') {
        expect(guidance).toContain('memory.md');
        expect(guidance).toContain('portable');
      } else {
        expect(guidance).toContain('/Applications/pimote');
        expect(guidance).not.toMatch(/npm updates/i);
      }
    } finally {
      vi.restoreAllMocks();
      await manager.dispose();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('runs session_start and resource discovery before an unobserved open, once per runtime', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pimote-real-bindings-'));
    let starts = 0;
    let discoveries = 0;
    const rendered: Array<string> = [];
    const probe: ExtensionFactory = (pi) => {
      pi.on('resources_discover', () => {
        discoveries++;
        return {};
      });
      pi.on('session_start', (_event, ctx) => {
        starts++;
        rendered.push(ctx.ui.theme.fg('accent', 'Ready'));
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
      expect(rendered.map(stripVTControlCharacters)).toEqual(['Ready', 'Ready']);
      expect(slot.sessionState.extensionsBound).toBe(true);
    } finally {
      await manager.dispose();
      await rm(root, { recursive: true, force: true });
    }
  });
});
