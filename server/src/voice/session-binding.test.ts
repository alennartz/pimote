import { describe, expect, it, vi } from 'vitest';
import type { AgentSession, CreateAgentSessionRuntimeFactory, CreateAgentSessionServicesOptions, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type * as PiCodingAgent from '@earendil-works/pi-coding-agent';

const mock = vi.hoisted(() => ({
  factory: null as CreateAgentSessionRuntimeFactory | null,
  voiceFactories: [] as Array<ExtensionFactory>,
  loadedFactories: [] as Array<ReadonlyArray<unknown>>,
  sessions: [] as Array<AgentSession>,
  getSessions: [] as Array<() => AgentSession>,
}));

vi.mock('./index.js', () => ({
  createVoiceExtension: (options: { getSession: () => AgentSession }) => {
    mock.getSessions.push(options.getSession);
    const voice: ExtensionFactory = () => {};
    mock.voiceFactories.push(voice);
    return voice;
  },
}));
vi.mock('../git-branch.js', () => ({ getGitBranch: async () => null }));
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof PiCodingAgent>()),
  ModelRuntime: { create: async () => ({ getAvailable: async () => [] }) },
  createAgentSessionServices: async (options: CreateAgentSessionServicesOptions) => {
    mock.loadedFactories.push(options.resourceLoaderOptions?.extensionFactories ?? []);
    return { diagnostics: [] };
  },
  createAgentSessionFromServices: async () => {
    const session = {
      sessionId: `session-${mock.sessions.length}`,
      isStreaming: false,
      messages: [],
      subscribe: () => () => {},
      bindExtensions: vi.fn(async () => {}),
      setSteeringMode: () => {},
      setFollowUpMode: () => {},
    } as unknown as AgentSession;
    mock.sessions.push(session);
    return { session };
  },
  createAgentSessionRuntime: async (factory: CreateAgentSessionRuntimeFactory, args: Parameters<CreateAgentSessionRuntimeFactory>[0]) => {
    mock.factory = factory;
    const created = await factory(args);
    return { ...created, setRebindSession: vi.fn(), dispose: vi.fn(async () => {}) };
  },
}));

import { PimoteSessionManager } from '../session-manager.js';
import type { PushNotificationService } from '../push-notification.js';

describe('voice session binding', () => {
  it('binds a fresh voice factory to each newly constructed or replacement session', async () => {
    const manager = await PimoteSessionManager.create(
      {
        roots: [],
        managerRoot: '/tmp',
        idleTimeout: 1000,
        bufferSize: 10,
        port: 0,
        voice: { speechmuxSignalUrl: 'http://test', speechmuxLlmWsUrl: 'ws://test' },
        defaultInterpreterModel: 'test/voice',
      },
      { notify: async () => {} } as unknown as PushNotificationService,
    );
    await manager.openSession('/tmp');
    expect(mock.getSessions[0]()).toBe(mock.sessions[0]);
    await mock.factory!({
      cwd: '/tmp',
      agentDir: '/tmp',
      sessionManager: {} as Parameters<CreateAgentSessionRuntimeFactory>[0]['sessionManager'],
      sessionStartEvent: { type: 'session_start', reason: 'new' },
    });
    expect(mock.voiceFactories).toHaveLength(2);
    expect(mock.loadedFactories[0]).toContain(mock.voiceFactories[0]);
    expect(mock.loadedFactories[1]).toContain(mock.voiceFactories[1]);
    expect(mock.loadedFactories[1]).not.toContain(mock.voiceFactories[0]);
    expect(mock.getSessions[0]()).toBe(mock.sessions[0]);
    expect(mock.getSessions[1]()).toBe(mock.sessions[1]);
  });
});
