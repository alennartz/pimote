import { describe, expect, it, vi } from 'vitest';
import type { AgentSession, CreateAgentSessionRuntimeFactory, CreateAgentSessionServicesOptions, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type * as PiCodingAgent from '@earendil-works/pi-coding-agent';

const mock = vi.hoisted(() => ({
  factory: null as CreateAgentSessionRuntimeFactory | null,
  factories: [] as Array<ExtensionFactory>,
  conversations: [] as Array<AgentSession>,
  getConversations: [] as Array<() => AgentSession>,
}));

vi.mock('./index.js', () => ({
  createVoiceExtension: (options: { getConversation: () => AgentSession }) => {
    mock.getConversations.push(options.getConversation);
    const voiceFactory: ExtensionFactory = () => {};
    mock.factories.push(voiceFactory);
    return voiceFactory;
  },
}));
vi.mock('../git-branch.js', () => ({ getGitBranch: async () => null }));
vi.mock('@earendil-works/pi-coding-agent', async (importOriginal) => ({
  ...(await importOriginal<typeof PiCodingAgent>()),
  ModelRuntime: { create: async () => ({ getAvailable: async () => [] }) },
  createAgentSessionServices: async (options: CreateAgentSessionServicesOptions) => {
    expect(options.resourceLoaderOptions?.extensionFactories).toContain(mock.factories.at(-1));
    return { diagnostics: [] };
  },
  createAgentSessionFromServices: async () => {
    const session = {
      sessionId: `conversation-${mock.conversations.length}`,
      isStreaming: false,
      messages: [],
      subscribe: () => () => {},
      bindExtensions: vi.fn(async () => {}),
      setSteeringMode: () => {},
      setFollowUpMode: () => {},
    } as unknown as AgentSession;
    mock.conversations.push(session);
    return { session };
  },
  createAgentSessionRuntime: async (factory: CreateAgentSessionRuntimeFactory, args: Parameters<CreateAgentSessionRuntimeFactory>[0]) => {
    mock.factory = factory;
    const created = await factory(args);
    return { ...created, setRebindSession: vi.fn(), dispose: vi.fn(async () => {}) };
  },
}));

import { PimoteConversationManager } from '../conversation-manager.js';
import type { PushNotificationService } from '../push-notification.js';

describe('voice session binding', () => {
  it('binds a fresh voice factory to each newly constructed or replacement session', async () => {
    const manager = await PimoteConversationManager.create(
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
    await manager.openConversation('/tmp');
    expect(mock.getConversations[0]()).toBe(mock.conversations[0]);
    await mock.factory!({
      cwd: '/tmp',
      agentDir: '/tmp',
      sessionManager: {} as Parameters<CreateAgentSessionRuntimeFactory>[0]['sessionManager'],
      sessionStartEvent: { type: 'session_start', reason: 'new' },
    });
    expect(mock.factories[1]).not.toBe(mock.factories[0]);
    expect(mock.getConversations[0]()).toBe(mock.conversations[0]);
    expect(mock.getConversations[1]()).toBe(mock.conversations[1]);
  });
});
