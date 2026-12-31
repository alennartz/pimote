import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { PimoteEvent, PimoteAgentMessage, WorkspaceInfo, PimoteResponse, SubagentNodeSnapshot, ConversationState, SessionOpenedEvent } from '@pimote/shared';
import {
  SessionRegistry,
  routeNotificationIntent,
  sessionRegistry,
  openExistingSession,
  openTeam,
  openNewSession,
  newSessionInWorkspace,
  closeSession,
  replaceSessionWithFresh,
  MAX_TOOL_PARTIAL_CHARS,
  MAX_BASH_LIVE_OUTPUT_BYTES,
} from './session-registry.svelte.js';
import { connection } from './connection.svelte.js';
import { userIdentity } from './user-identity.svelte.js';
import { commandStore } from './command-store.svelte.js';
import { editorTextRequest } from './input-bar.svelte.js';
import { serverCapabilities } from './server-capabilities.svelte.js';
import { hasSessionFeature } from '../session-harness.js';
import { createFakeWebSocket } from '../../test/fake-websocket.js';

const FakeWebSocket = createFakeWebSocket();
type FakeWebSocket = InstanceType<typeof FakeWebSocket>;

function makeSessionEvent(type: string, sessionId: string, extra: Record<string, any> = {}): PimoteEvent {
  return { type, sessionId, cursor: 0, ...extra } as any;
}

function makeUserMessage(text: string): PimoteAgentMessage {
  return { role: 'user', content: [{ type: 'text', text }] };
}

function makeAssistantMessage(text: string): PimoteAgentMessage {
  return { role: 'assistant', content: [{ type: 'text', text }] };
}

function makeRuntimeState(sessionId: string, cwd?: string): ConversationState {
  const state: ConversationState = {
    sessionId,
    sessionFile: undefined,
    model: null,
    thinkingLevel: 'off',
    availableThinkingLevels: [],
    isStreaming: false,
    isCompacting: false,
    autoCompactionEnabled: false,
    messageCount: 0,
  };
  if (cwd !== undefined) {
    state.cwd = cwd;
  }
  return state;
}

describe('SessionRegistry', () => {
  let registry: SessionRegistry;

  beforeEach(() => {
    registry = new SessionRegistry();
  });

  describe('prompt commands', () => {
    it('uses the runtime snapshot on open and reconnect', () => {
      registry.addSession('s1', '/workspace', 'workspace');
      const commands = [{ name: 'review', description: 'Review changes', argumentHint: '<path>' }];
      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        messages: [],
        state: { ...makeRuntimeState('s1'), features: ['promptCommands'], promptCommands: commands },
      });

      expect(registry.sessions.s1.promptCommands).toEqual(commands);
      expect(hasSessionFeature(registry.sessions.s1, 'promptCommands')).toBe(true);

      registry.handleEvent({
        type: 'connection_restored',
        sessionId: 's1',
        state: { ...makeRuntimeState('s1'), features: [], promptCommands: [] },
      });

      expect(registry.sessions.s1.promptCommands).toEqual([]);
      expect(hasSessionFeature(registry.sessions.s1, 'promptCommands')).toBe(false);
    });

    it('replaces the command list from replay and clears it from a live update', () => {
      registry.addSession('s1', '/workspace', 'workspace');
      const old = [{ name: 'review', description: 'Review changes' }];
      const next = [{ name: 'status', description: 'Show status' }];
      registry.handleEvent({
        type: 'session_prompt_commands',
        sessionId: 's1',
        cursor: 1,
        features: ['promptCommands'],
        promptCommands: old,
      });
      expect(registry.sessions.s1.promptCommands).toEqual(old);

      registry.handleEvent({
        type: 'buffered_events',
        sessionId: 's1',
        events: [{ type: 'session_prompt_commands', sessionId: 's1', cursor: 2, features: ['promptCommands'], promptCommands: next }],
      });
      expect(registry.sessions.s1.promptCommands).toEqual(next);

      registry.handleEvent({ type: 'session_prompt_commands', sessionId: 's1', cursor: 3, features: [], promptCommands: [] });
      expect(registry.sessions.s1.promptCommands).toEqual([]);
      expect(hasSessionFeature(registry.sessions.s1, 'promptCommands')).toBe(false);
    });
  });

  describe('Session Lifecycle', () => {
    it('does not offer unconfirmed controls while a deep-linked session opens', () => {
      const legacy = { type: 'server_capabilities' as const, voice: false, tagSnippets: [] };
      serverCapabilities.handleEvent({ ...legacy, harnesses: [{ id: 'default', label: 'Default', default: true, features: ['shell'] }] });
      try {
        registry.addSession('s1', '', 'Unknown');
        expect(hasSessionFeature(registry.sessions.s1, 'shell')).toBe(false);
        registry.handleEvent({ type: 'full_resync', sessionId: 's1', messages: [], state: { ...makeRuntimeState('s1'), features: ['thinkingLevel'] } });
        expect(hasSessionFeature(registry.sessions.s1, 'shell')).toBe(false);
        expect(hasSessionFeature(registry.sessions.s1, 'thinkingLevel')).toBe(true);
      } finally {
        serverCapabilities.handleEvent(legacy);
      }
    });

    it('addSession() creates an entry with correct initial state', () => {
      registry.addSession('s1', '/home/user/projects/myapp', 'myapp');
      const session = registry.sessions['s1'];
      expect(session).toBeDefined();
      expect(session.sessionId).toBe('s1');
      expect(session.workspacePath).toBe('/home/user/projects/myapp');
      expect(session.workspaceName).toBe('myapp');
      expect(session.status).toBe('idle');
      expect(session.isStreaming).toBe(false);
      expect(session.isCompacting).toBe(false);
      expect(session.messages).toEqual([]);
      expect(session.needsAttention).toBe(false);
      expect(session.firstMessage).toBeUndefined();
      expect(session.model).toBeNull();
      expect(session.thinkingLevel).toBe('off');
      expect(session.streamingMessage).toBeNull();
      expect(session.streamingKey).toBeNull();
      expect(session.messageKeys).toEqual([]);
      expect(Object.keys(session.toolExecutions).length).toBe(0);
      expect(session.bashExecutions).toEqual({});
      expect(session.autoCompactionEnabled).toBe(false);
      expect(session.messageCount).toBe(0);
      expect(session.conflictingProcesses).toEqual([]);
    });

    it('restores the composer draft when a profile session is re-adopted after reload', () => {
      const values = new Map<string, string>();
      const storage = {
        getItem: (key: string) => values.get(key) ?? null,
        setItem: (key: string, value: string) => values.set(key, value),
        removeItem: (key: string) => values.delete(key),
      } as unknown as Storage;
      vi.stubGlobal('sessionStorage', storage);
      try {
        registry.addSession('s1', '/path', 'proj');
        registry.setDraftText('s1', 'unsent prompt');

        const reloaded = new SessionRegistry();
        reloaded.addSession('s1', '/path', 'proj', { restoreDraft: true });

        expect(reloaded.sessions.s1.draftText).toBe('unsent prompt');
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it('removeSession() deletes the entry', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.removeSession('s1');
      expect(registry.sessions['s1']).toBeUndefined();
    });

    it('removeSession() for unknown sessionId does nothing', () => {
      expect(() => registry.removeSession('nonexistent')).not.toThrow();
    });

    it('removeSession() for the viewed session sets viewedSessionId to null', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.switchTo('s1');
      expect(registry.viewedSessionId).toBe('s1');
      registry.removeSession('s1');
      expect(registry.viewedSessionId).toBeNull();
    });
  });

  it('rejects late prompt dispatch only on the switching session and releases it after a failed switch', async () => {
    registry.addSession('switching', '/workspace', 'workspace');
    registry.addSession('other', '/workspace', 'workspace');
    const pending = Promise.withResolvers<PimoteResponse>();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'ack', success: true }).mockReturnValueOnce(pending.promise);
    try {
      const switching = registry.switchHarness('switching', { harnessId: 'claude' });
      const prompt = { type: 'prompt', message: 'finished uploading' } as const;
      await expect(registry.sendSurfaceCommand('switching', prompt)).rejects.toThrow('switch');
      await registry.sendSurfaceCommand('other', prompt);
      expect(send).toHaveBeenCalledWith({ ...prompt, sessionId: 'other' });
      expect(send).not.toHaveBeenCalledWith({ ...prompt, sessionId: 'switching' });
      pending.resolve({ id: 'switch', success: false, error: 'Switch rejected' });
      await expect(switching).rejects.toThrow('Switch rejected');
      await registry.sendSurfaceCommand('switching', prompt);
      expect(send).toHaveBeenCalledWith({ ...prompt, sessionId: 'switching' });
    } finally {
      send.mockRestore();
    }
  });

  it('keeps the Pi snapshot when a prior harness state request arrives after another tab switches', async () => {
    const sessionId = 'shared';
    const external = { ...makeRuntimeState(sessionId), harnessId: 'claude', harnessLabel: 'Claude', features: ['promptCommands'] as const };
    const pi = { ...makeRuntimeState(sessionId), harnessId: 'pi', harnessLabel: 'Pi', features: ['shell'] as const };
    registry.addSession(sessionId, '/workspace', 'workspace');
    registry.handleEvent({ type: 'full_resync', sessionId, state: external, messages: [] });
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'old', success: true, data: { state: external } });
    try {
      const pending = registry.sendSurfaceCommand(sessionId, { type: 'get_state' });
      registry.handleEvent({ type: 'full_resync', sessionId, state: pi, messages: [] });
      await pending;
      expect(registry.sessions[sessionId]).toMatchObject({ harnessId: 'pi', harnessLabel: 'Pi', features: ['shell'] });
    } finally {
      send.mockRestore();
    }
  });

  it('projects negotiated features from snapshots, push updates, and reconnect', async () => {
    const sessionId = 'capabilities';
    const identity = { harnessId: 'registered-tool', harnessLabel: 'Registered Tool' };
    const readFeatures = () => registry.getSessionState(sessionId)?.features;
    registry.addSession(sessionId, '/workspace', 'workspace', identity);
    registry.handleEvent({
      type: 'full_resync',
      sessionId,
      state: { ...makeRuntimeState(sessionId), ...identity, features: ['imageInput', 'cancel'] },
      messages: [],
    });
    expect(readFeatures()).toEqual(['imageInput', 'cancel']);

    registry.handleEvent({
      type: 'session_state_changed',
      sessionId,
      workspacePath: '/workspace',
      liveStatus: 'idle',
      connectedClientId: null,
      workspaceActiveSessionCount: 1,
      workspaceActiveStatus: 'idle',
      features: ['imageInput'],
    });
    expect(readFeatures()).toEqual(['imageInput']);

    registry.handleEvent({
      type: 'session_settings_changed',
      sessionId,
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      autoCompactionEnabled: false,
      features: [],
    });
    expect(readFeatures()).toEqual([]);

    const send = vi.spyOn(connection, 'send').mockResolvedValue({
      id: 'state',
      success: true,
      data: { state: { ...makeRuntimeState(sessionId), ...identity, features: ['treeNavigation'] } },
    });
    try {
      await registry.sendSurfaceCommand(sessionId, { type: 'get_state' });
      expect(readFeatures()).toEqual(['treeNavigation']);
    } finally {
      send.mockRestore();
    }

    registry.handleEvent({ type: 'connection_restored', sessionId, state: { ...makeRuntimeState(sessionId), ...identity } });
    expect(readFeatures()).toEqual(['treeNavigation']);
    registry.handleEvent({ type: 'connection_restored', sessionId, state: { ...makeRuntimeState(sessionId), ...identity, features: ['cancel'] } });
    expect(readFeatures()).toEqual(['cancel']);
  });

  it('projects context usage from state and live updates, and clears it on an explicit reset', async () => {
    const sessionId = 'measured';
    const state = makeRuntimeState(sessionId);
    const readUsage = () => registry.getSessionState(sessionId)?.contextUsage;
    registry.addSession(sessionId, '/workspace', 'workspace', { features: ['cancel'] });
    registry.handleEvent({ type: 'full_resync', sessionId, state: { ...state, contextUsage: { percent: 10, contextWindow: 100_000 } }, messages: [] });
    expect(readUsage()).toEqual({ percent: 10, contextWindow: 100_000 });

    registry.handleEvent({
      type: 'buffered_events',
      sessionId,
      events: [{ type: 'session_context_usage', sessionId, cursor: 1, features: ['cancel', 'contextUsage'], contextUsage: { percent: 30, contextWindow: 100_000 } }],
    });
    expect(readUsage()).toEqual({ percent: 30, contextWindow: 100_000 });
    expect(registry.getSessionState(sessionId)?.features).toContain('contextUsage');

    const send = vi.spyOn(connection, 'send').mockResolvedValue({
      id: 'state',
      success: true,
      data: { state: { ...state, contextUsage: { percent: 55, contextWindow: 100_000 } } },
    });
    try {
      await registry.sendSurfaceCommand(sessionId, { type: 'get_state' });
      expect(readUsage()).toEqual({ percent: 55, contextWindow: 100_000 });
    } finally {
      send.mockRestore();
    }

    registry.handleEvent({ type: 'connection_restored', sessionId, state });
    expect(readUsage()).toEqual({ percent: 55, contextWindow: 100_000 });
    registry.handleEvent({ type: 'connection_restored', sessionId, state: { ...state, contextUsage: null } });
    expect(readUsage()).toBeNull();
  });

  it('uses reported token totals from state snapshots and clears them on resync without usage', () => {
    const sessionId = 's1';
    const state = makeRuntimeState(sessionId);
    const readUsage = () => registry.getSessionState(sessionId)?.tokenUsage;
    registry.addSession(sessionId, '/workspace', 'workspace', { features: ['usage'] });
    const initialUsage = { input: 31, output: 4, total: 35 };
    registry.handleEvent({ type: 'full_resync', sessionId, state: { ...state, tokenUsage: initialUsage }, messages: [] });
    expect(readUsage()).toEqual(initialUsage);

    const restoredUsage = { input: 61, output: 6, cacheRead: 0, total: 67 };
    registry.handleEvent({ type: 'connection_restored', sessionId, state: { ...state, tokenUsage: restoredUsage } });
    expect(readUsage()).toEqual(restoredUsage);

    registry.handleEvent({ type: 'full_resync', sessionId, state, messages: [] });
    expect(readUsage()).toBeUndefined();
  });

  it('accepts session metadata with reported tokens and no cost', async () => {
    const sessionId = 's1';
    const tokenUsage = { input: 50, output: 5, reasoning: 1, total: 55 };
    registry.addSession(sessionId, '/workspace', 'workspace', { features: ['usage'] });
    registry.updateMeta(sessionId, { gitBranch: null, contextUsage: null, lifetimeCostUsd: 1 });
    const send = vi.spyOn(connection, 'send').mockResolvedValue({
      id: 'meta',
      success: true,
      data: { meta: { gitBranch: null, contextUsage: null, tokenUsage } },
    });
    try {
      await registry.sendSurfaceCommand(sessionId, { type: 'get_session_meta' });
      expect(registry.getSessionState(sessionId)?.tokenUsage).toEqual(tokenUsage);
      expect(registry.getSessionState(sessionId)?.lifetimeCostUsd).toBeNull();
    } finally {
      send.mockRestore();
    }
  });

  describe('Viewed Session', () => {
    it('viewed returns null when no session is viewed', () => {
      expect(registry.viewed).toBeNull();
    });

    it('viewed returns the correct session after switchTo()', () => {
      registry.addSession('s1', '/path/a', 'a');
      registry.addSession('s2', '/path/b', 'b');
      registry.switchTo('s2');
      expect(registry.viewed).toBe(registry.sessions['s2']);
    });

    it('keeps new Team posts unread until the board is viewed, without waiting for an agent run', () => {
      const sessionId = 'local~team-12345678-abcd-4321-bcda-432112345678';
      registry.addSession(sessionId, 'team:12345678-abcd-4321-bcda-432112345678', 'Release');
      registry.addSession('other', '/project', 'Project');
      registry.switchTo('other');
      const sam = { kind: 'human' as const, id: 'Sam', name: 'Sam', handle: 'sam' };
      const post = { ...makeUserMessage('Ready?'), author: sam, username: sam.id };
      const reply = { ...makeAssistantMessage('Yes'), author: { kind: 'agent' as const, id: 'ada', name: 'Ada', handle: 'ada' } };
      const snapshot = { type: 'full_resync' as const, sessionId, state: { ...makeRuntimeState(sessionId), messageCount: 1 }, messages: [post] };
      registry.handleEvent(snapshot);
      expect(registry.sessions[sessionId].needsAttention).toBe(false);

      registry.handleEvent({ type: 'message_end', sessionId, cursor: 2, message: reply });
      expect(registry.sessions[sessionId]).toMatchObject({ needsAttention: true, status: 'idle' });
      registry.handleEvent({ ...snapshot, state: { ...snapshot.state, messageCount: 2 }, messages: [post, reply] });
      expect(registry.sessions[sessionId].needsAttention).toBe(true);
      registry.switchTo(sessionId);
      expect(registry.viewed?.needsAttention).toBe(false);
      registry.handleEvent({ type: 'message_end', sessionId, cursor: 3, message: post });
      expect(registry.viewed?.needsAttention).toBe(false);

      registry.switchTo('other');
      registry.handleEvent({ type: 'message_end', sessionId, cursor: 4, message: { ...makeUserMessage('@me thoughts?'), author: sam, username: sam.id } });
      expect(registry.sessions[sessionId].needsAttention).toBe(true);
      registry.applyUserSessionFacts({ order: ['other', sessionId], selectedSessionId: sessionId, orderVersion: 1, automatic: true });
      registry.handleEvent({ type: 'message_end', sessionId, cursor: 5, message: reply });
      expect(registry.sessions[sessionId].needsAttention).toBe(false);
    });

    it('does not flag my own Team posts when I have switched away before the echo', () => {
      const sessionId = 'local~team-12345678-abcd-4321-bcda-432112345678';
      registry.addSession(sessionId, 'team:12345678-abcd-4321-bcda-432112345678', 'Release');
      registry.addSession('other', '/project', 'Project');
      registry.switchTo(sessionId);
      registry.addOptimisticUserMessage(sessionId, 'Hi', 'local');
      registry.switchTo('other');
      registry.handleEvent({ type: 'message_end', sessionId, cursor: 1, clientMessageId: 'local', message: makeUserMessage('Hi') });
      const author = { kind: 'human' as const, id: userIdentity.connectionName, name: 'Me', handle: 'me' };
      registry.handleEvent({ type: 'message_end', sessionId, cursor: 2, message: { ...makeUserMessage('Update'), author, username: author.id } });
      expect(registry.sessions[sessionId].needsAttention).toBe(false);
      expect(registry.sessions[sessionId].messages).toHaveLength(2);
    });

    it('agent_settled with aborted does not mark a background session as needing attention', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addSession('s2', '/path2', 'proj2');
      registry.switchTo('s1');
      registry.handleEvent(makeSessionEvent('agent_start', 's2'));
      // The user aborted s2 themselves: the settle needs no attention flag.
      registry.handleEvent(makeSessionEvent('agent_settled', 's2', { aborted: true }));
      expect(registry.sessions['s2'].needsAttention).toBe(false);
      expect(registry.sessions['s2'].status).toBe('idle');
    });

    it('switchTo() with unknown sessionId sets viewedSessionId (no error)', () => {
      expect(() => registry.switchTo('unknown')).not.toThrow();
      expect(registry.viewedSessionId).toBe('unknown');
    });

    it('goHome() clears viewedSessionId so the dashboard renders', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.switchTo('s1');
      expect(registry.viewedSessionId).toBe('s1');

      registry.goHome();
      expect(registry.viewedSessionId).toBeNull();
      // The session itself stays open in the tray
      expect(registry.sessions['s1']).toBeDefined();
    });

    it('adoptHomeRoute() clears viewedSessionId after back-navigation to "/"', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.switchTo('s1');
      expect(registry.viewedSessionId).toBe('s1');

      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed });
      toViewed.mockClear();

      registry.adoptHomeRoute();
      expect(registry.viewedSessionId).toBeNull();
      // The URL already says "/" — adopting must not navigate again.
      expect(toViewed).not.toHaveBeenCalled();
      // The session itself stays open in the tray, as with goHome()
      expect(registry.sessions['s1']).toBeDefined();
    });

    it('adoptHomeRoute() when already home is a no-op', () => {
      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed });

      registry.adoptHomeRoute();
      expect(registry.viewedSessionId).toBeNull();
      expect(toViewed).not.toHaveBeenCalled();
    });
  });

  describe('View Navigation', () => {
    it('switchTo() marks the URL navigation in flight until the route observes it', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addSession('s2', '/path2', 'proj2');
      registry.setViewNavigator({ toViewed: vi.fn() });

      expect(registry.isViewNavigationPending()).toBe(false);
      registry.switchTo('s2');
      expect(registry.isViewNavigationPending()).toBe(true);

      registry.clearViewNavigation();
      expect(registry.isViewNavigationPending()).toBe(false);
    });

    it('replaceSession() of the viewed session marks the rekey navigation (New chip)', () => {
      registry.addSession('pending-uuid', '/path', 'proj');
      registry.setViewNavigator({ toViewed: vi.fn() });
      registry.switchTo('pending-uuid');
      registry.clearViewNavigation();

      registry.replaceSession('pending-uuid', 's-real', '/path', 'proj');
      expect(registry.viewedSessionId).toBe('s-real');
      expect(registry.isViewNavigationPending()).toBe(true);
    });

    it('removeSession() of the viewed session marks the remap navigation', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addSession('s2', '/path2', 'proj2');
      registry.setViewNavigator({ toViewed: vi.fn() });
      registry.switchTo('s1');
      registry.clearViewNavigation();

      registry.removeSession('s1');
      expect(registry.viewedSessionId).toBe('s2');
      expect(registry.isViewNavigationPending()).toBe(true);
    });

    it('goHome() marks a pending navigation to the dashboard (null target)', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.setViewNavigator({ toViewed: vi.fn() });
      registry.switchTo('s1');
      registry.clearViewNavigation();

      registry.goHome();
      expect(registry.viewedSessionId).toBeNull();
      expect(registry.isViewNavigationPending()).toBe(true);
    });

    it('adoptRouteView()/adoptHomeRoute() clear the marker — the URL took the lead', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addSession('s2', '/path2', 'proj2');
      registry.setViewNavigator({ toViewed: vi.fn() });
      registry.switchTo('s2');
      expect(registry.isViewNavigationPending()).toBe(true);

      registry.adoptRouteView('s1');
      expect(registry.isViewNavigationPending()).toBe(false);

      registry.switchTo('s2');
      registry.adoptHomeRoute();
      expect(registry.isViewNavigationPending()).toBe(false);
    });

    it('without a view navigator (SSR/tests) no navigation is ever claimed', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.switchTo('s1');
      expect(registry.isViewNavigationPending()).toBe(false);
    });
  });

  describe('Active Sessions', () => {
    it('activeSessions returns empty array when no sessions exist', () => {
      expect(registry.activeSessions).toEqual([]);
    });

    it('activeSessions returns all sessions in the registry', () => {
      registry.addSession('s1', '/path/a', 'a');
      registry.addSession('s2', '/path/b', 'b');
      expect(registry.activeSessions).toHaveLength(2);
      const ids = registry.activeSessions.map((s) => s.sessionId);
      expect(ids).toContain('s1');
      expect(ids).toContain('s2');
    });
  });

  describe('Session Meta', () => {
    it('updateMeta() propagates git branch to sessions in the same workspace only', () => {
      registry.addSession('s1', '/repo/app', 'app');
      registry.addSession('s2', '/repo/app', 'app');
      registry.addSession('s3', '/repo/other', 'other');

      registry.sessions['s2'].gitBranch = 'main';
      registry.sessions['s3'].gitBranch = 'release';

      registry.updateMeta('s1', {
        gitBranch: 'feature/live-branch',
        contextUsage: { percent: 12, contextWindow: 128_000 },
        lifetimeCostUsd: 0,
      });

      expect(registry.sessions['s1'].gitBranch).toBe('feature/live-branch');
      expect(registry.sessions['s2'].gitBranch).toBe('feature/live-branch');
      expect(registry.sessions['s3'].gitBranch).toBe('release');
      expect(registry.sessions['s2'].contextUsage).toBeNull();
    });

    it('updateMeta() assigns lifetimeCostUsd to the target session only', () => {
      registry.addSession('s1', '/repo/app', 'app');
      registry.addSession('s2', '/repo/app', 'app');

      registry.updateMeta('s1', {
        gitBranch: null,
        contextUsage: null,
        lifetimeCostUsd: 1.23,
      });

      expect(registry.sessions['s1'].lifetimeCostUsd).toBe(1.23);
      // Cost is session-specific (like contextUsage), not workspace-level like gitBranch.
      expect(registry.sessions['s2'].lifetimeCostUsd).toBeNull();
    });

    it('leaves lifetime cost unknown until metadata arrives', () => {
      registry.addSession('s1', '/repo/app', 'app');
      expect(registry.sessions['s1'].lifetimeCostUsd).toBeNull();
    });

    it('session_state_changed applies git branch updates by workspace', () => {
      registry.addSession('s1', '/repo/app', 'app');
      registry.addSession('s2', '/repo/app', 'app');
      registry.addSession('s3', '/repo/other', 'other');
      registry.sessions['s1'].gitBranch = 'main';
      registry.sessions['s2'].gitBranch = 'main';
      registry.sessions['s3'].gitBranch = 'release';

      registry.handleEvent({
        type: 'session_state_changed',
        sessionId: 's1',
        workspacePath: '/repo/app',
        liveStatus: 'idle',
        connectedClientId: null,
        workspaceActiveSessionCount: 1,
        workspaceActiveStatus: 'idle',
        gitBranch: 'feature/worktree',
      });

      expect(registry.sessions['s1'].gitBranch).toBe('feature/worktree');
      expect(registry.sessions['s2'].gitBranch).toBe('feature/worktree');
      expect(registry.sessions['s3'].gitBranch).toBe('release');
    });

    it('session_state_changed updates and clears the active session name', () => {
      registry.addSession('s1', '/repo/app', 'app');
      registry.sessions['s1'].sessionName = 'Previous name';

      registry.handleEvent({
        type: 'session_state_changed',
        sessionId: 's1',
        workspacePath: '/repo/app',
        liveStatus: 'working',
        connectedClientId: null,
        workspaceActiveSessionCount: 1,
        workspaceActiveStatus: 'working',
        sessionName: 'New name',
      });
      expect(registry.sessions['s1'].sessionName).toBe('New name');

      registry.handleEvent({
        type: 'session_state_changed',
        sessionId: 's1',
        workspacePath: '/repo/app',
        liveStatus: 'working',
        connectedClientId: null,
        workspaceActiveSessionCount: 1,
        workspaceActiveStatus: 'working',
        sessionName: '',
      });
      expect(registry.sessions['s1'].sessionName).toBeNull();
    });
  });

  describe('Event Routing — Streaming State', () => {
    it('starts working on agent_start and stays working until agent_settled', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      expect(registry.sessions['s1'].status).toBe('working');
      expect(registry.sessions['s1'].isStreaming).toBe(true);

      // Terminal agent_end is a per-attempt content boundary, not the idle
      // boundary — a queued continuation or compaction may still follow, so the
      // session stays "working" until it genuinely settles.
      registry.handleEvent(makeSessionEvent('agent_end', 's1'));
      expect(registry.sessions['s1'].status).toBe('working');
      expect(registry.sessions['s1'].isStreaming).toBe(true);
      // agent_settled is the authoritative idle boundary.
      registry.handleEvent(makeSessionEvent('agent_settled', 's1'));
      const session = registry.sessions['s1'];
      expect(session.status).toBe('idle');
      expect(session.isStreaming).toBe(false);
    });

    it('agent_end clears an in-flight streamingMessage (e.g. abort during thinking)', () => {
      // Scenario: user aborts during a streaming thinking block. The SDK does not
      // emit message_end for the partial message — only agent_end. Without the
      // defensive clear, streamingMessage would linger and the UI would keep
      // treating the session as "streaming".
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'thinking', text: '' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'thinking', text: 'hmm…' },
        }),
      );
      expect(registry.sessions['s1'].streamingMessage).not.toBeNull();

      registry.handleEvent(makeSessionEvent('agent_end', 's1'));
      const session = registry.sessions['s1'];
      // Content cleanup runs on agent_end; the idle transition waits for
      // agent_settled, so isStreaming is still true here.
      expect(session.isStreaming).toBe(true);
      expect(session.streamingMessage).toBeNull();
      expect(session.streamingKey).toBeNull();
    });

    it('applies metadata piggybacked on lifecycle events without a follow-up request', () => {
      registry.addSession('s1', '/path', 'proj');
      const send = vi.spyOn(connection, 'send');
      try {
        registry.handleEvent(makeSessionEvent('agent_start', 's1'));
        registry.handleEvent(makeSessionEvent('auto_compaction_end', 's1', { meta: { gitBranch: null, contextUsage: null, lifetimeCostUsd: 1.23 } }));
        expect(registry.sessions['s1'].status).toBe('working');
        expect(registry.sessions['s1'].lifetimeCostUsd).toBe(1.23);

        registry.handleEvent(makeSessionEvent('agent_settled', 's1', { meta: { gitBranch: null, contextUsage: null, lifetimeCostUsd: 2.34 } }));
        expect(registry.sessions['s1'].status).toBe('idle');
        expect(registry.sessions['s1'].lifetimeCostUsd).toBe(2.34);
        expect(send).not.toHaveBeenCalled();
      } finally {
        send.mockRestore();
      }
    });

    it('agent_end with willRetry stays working (retry is not a real end)', () => {
      // The SDK detected a retryable error and will re-run the prompt after
      // backoff (a fresh agent_start follows). The session must stay working
      // and keep its in-flight streaming message rather than flicker to idle.
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'text', text: '' },
        }),
      );
      registry.handleEvent(makeSessionEvent('agent_end', 's1', { willRetry: true }));
      const session = registry.sessions['s1'];
      expect(session.status).toBe('working');
      expect(session.isStreaming).toBe(true);
      expect(session.streamingMessage).not.toBeNull();
    });

    it('auto_retry_end with success:false ends streaming (user aborted during retry backoff)', () => {
      // When the user aborts during the retry-sleep backoff, the SDK cancels
      // the sleep and emits auto_retry_end{success:false}, but does NOT emit a
      // terminal agent_end (the prior agent_end already went out as
      // willRetry:true, which we intentionally ignore). Without handling this,
      // isStreaming stays true forever and the Abort button appears to do
      // nothing.
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'text', text: '' },
        }),
      );
      registry.handleEvent(makeSessionEvent('agent_end', 's1', { willRetry: true }));
      expect(registry.sessions['s1'].isStreaming).toBe(true);

      registry.handleEvent(makeSessionEvent('auto_retry_end', 's1', { success: false, attempt: 1, finalError: 'Retry cancelled' }));
      const session = registry.sessions['s1'];
      expect(session.status).toBe('idle');
      expect(session.isStreaming).toBe(false);
      expect(session.streamingMessage).toBeNull();
      expect(session.streamingKey).toBeNull();
    });

    it('auto_retry_end with success:true is a no-op (fresh agent_start follows)', () => {
      // When a retry attempt succeeds, the SDK emits auto_retry_end{success:true}
      // immediately followed by a fresh agent_start for the retried attempt.
      // We must NOT flip to idle here or the working state would flicker.
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      registry.handleEvent(makeSessionEvent('agent_end', 's1', { willRetry: true }));
      registry.handleEvent(makeSessionEvent('auto_retry_end', 's1', { success: true, attempt: 1 }));
      const session = registry.sessions['s1'];
      expect(session.status).toBe('working');
      expect(session.isStreaming).toBe(true);
    });

    it('events for unknown sessionId are ignored (no error)', () => {
      expect(() => registry.handleEvent(makeSessionEvent('agent_start', 'unknown'))).not.toThrow();
    });
  });

  describe('Event Routing — Messages', () => {
    it('custom_entry appends a display-only custom message with a matching key', () => {
      registry.addSession('s1', '/path', 'proj');
      const message = {
        role: 'custom',
        content: [{ type: 'text', text: 'the prompt' }],
        customType: 'print-prompt',
        display: true,
        fromEntry: true,
        entryId: 'ce-1',
      };
      registry.handleEvent(makeSessionEvent('custom_entry', 's1', { message }));
      const session = registry.sessions['s1'];
      expect(session.messages).toEqual([message]);
      expect(session.messageKeys).toHaveLength(1);
      expect(session.messageKeys[0]).toMatch(/^msg-\d+$/);
      expect(session.messageCount).toBe(1);
      // Display-only: never touches streaming state
      expect(session.streamingMessage).toBeNull();
    });

    it('message_start creates streamingMessage with role and empty content', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      const session = registry.sessions['s1'];
      expect(session.streamingMessage).toEqual({ role: 'assistant', content: [] });
      expect(session.streamingKey).toMatch(/^msg-\d+$/);
    });

    it('message_update subtype start creates content block at contentIndex', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'text', text: '' },
        }),
      );
      const sm = registry.sessions['s1'].streamingMessage!;
      expect(sm.content[0]).toEqual({ type: 'text', text: '', streaming: true });
    });

    it('message_update subtype delta appends text to existing block', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'text', text: '' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'text', text: 'Hello ' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'text', text: 'world' },
        }),
      );
      expect(registry.sessions['s1'].streamingMessage!.content[0].text).toBe('Hello world');
    });

    it('message_update subtype start for tool_call sets toolCallId and toolName', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'tool_call', text: '' },
          toolCallId: 'tc1',
          toolName: 'bash',
        }),
      );
      const block = registry.sessions['s1'].streamingMessage!.content[0];
      expect(block.type).toBe('tool_call');
      expect(block.toolCallId).toBe('tc1');
      expect(block.toolName).toBe('bash');
    });

    it('message_update with thinking content accumulates via delta', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'thinking', text: '' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'thinking', text: 'Let me ' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'thinking', text: 'think...' },
        }),
      );
      expect(registry.sessions['s1'].streamingMessage!.content[0].text).toBe('Let me think...');
    });

    it('message_end appends message, pushes streamingKey to messageKeys, and clears streaming state', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      const streamingKey = registry.sessions['s1'].streamingKey;
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'start',
          content: { type: 'text', text: '' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('message_update', 's1', {
          contentIndex: 0,
          subtype: 'delta',
          content: { type: 'text', text: 'streaming...' },
        }),
      );
      const msg = makeAssistantMessage('Final answer');
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: msg }));
      const session = registry.sessions['s1'];
      expect(session.messages).toHaveLength(1);
      expect(session.messages[0]).toEqual(msg);
      expect(session.streamingMessage).toBeNull();
      expect(session.streamingKey).toBeNull();
      expect(session.messageKeys).toEqual([streamingKey]);
    });

    it('message_end increments messageCount', () => {
      registry.addSession('s1', '/path', 'proj');
      const msg1 = makeAssistantMessage('First');
      const msg2 = makeAssistantMessage('Second');
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: msg1 }));
      expect(registry.sessions['s1'].messageCount).toBe(1);
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: msg2 }));
      expect(registry.sessions['s1'].messageCount).toBe(2);
    });
  });

  describe('Event Routing — Tool Calls', () => {
    it('tool_execution_start adds entry to toolExecutions', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc1',
          toolName: 'read',
          args: { path: '/foo' },
        }),
      );
      const execs = registry.sessions['s1'].toolExecutions;
      expect(execs['tc1']).toBeDefined();
      expect(execs['tc1'].name).toBe('read');
      expect(execs['tc1'].args).toEqual({ path: '/foo' });
      expect(execs['tc1'].partialResult).toBe('');
      expect(execs['tc1'].status).toBe('running');
    });

    it('bounds live tool partial output even when one update exceeds the remaining limit', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('tool_execution_start', 's1', { toolCallId: 'tc1', toolName: 'read', args: {} }));
      registry.handleEvent(makeSessionEvent('tool_execution_update', 's1', { toolCallId: 'tc1', content: 'a'.repeat(MAX_TOOL_PARTIAL_CHARS - 2) }));
      registry.handleEvent(makeSessionEvent('tool_execution_update', 's1', { toolCallId: 'tc1', content: 'bcdef' }));
      registry.handleEvent(makeSessionEvent('tool_execution_update', 's1', { toolCallId: 'tc1', content: 'more' }));

      const partial = registry.sessions['s1'].toolExecutions['tc1'].partialResult;
      expect(partial.length).toBe(MAX_TOOL_PARTIAL_CHARS);
      expect(partial.endsWith('bc')).toBe(true);
    });

    it('tool_execution_update appends to partialResult', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc1',
          toolName: 'bash',
          args: {},
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_update', 's1', {
          toolCallId: 'tc1',
          content: 'partial ',
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_update', 's1', {
          toolCallId: 'tc1',
          content: 'result',
        }),
      );
      expect(registry.sessions['s1'].toolExecutions['tc1'].partialResult).toBe('partial result');
    });

    it('tool_execution_end marks entry as completed with result', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc1',
          toolName: 'bash',
          args: {},
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_end', 's1', {
          toolCallId: 'tc1',
          result: 'done',
        }),
      );
      const exec = registry.sessions['s1'].toolExecutions['tc1'];
      expect(exec).toBeDefined();
      expect(exec.status).toBe('completed');
      expect(exec.result).toBe('done');
    });

    it('tool_execution_end stores durationMs for the status display', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc3',
          toolName: 'bash',
          args: {},
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_end', 's1', {
          toolCallId: 'tc3',
          result: 'done',
          durationMs: 42,
        }),
      );
      expect(registry.sessions['s1'].toolExecutions['tc3'].durationMs).toBe(42);
    });

    it('tool_execution_end reduces the SDK AgentToolResult wrapper to text plus data', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc2',
          toolName: 'pimote_static_host',
          args: {},
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_end', 's1', {
          toolCallId: 'tc2',
          result: {
            content: [{ type: 'text', text: '{"slug":"demo"}' }],
            details: { slug: 'demo' },
            structuredContent: { slug: 'demo' },
          },
          isError: false,
        }),
      );
      const exec = registry.sessions['s1'].toolExecutions['tc2'];
      expect(exec.status).toBe('completed');
      expect(exec.result).toBe('{"slug":"demo"}');
      expect(exec.data).toEqual({ slug: 'demo' });
    });

    it('tool_execution_end keeps read image data for live rendering', () => {
      registry.addSession('s1', '/path', 'proj');
      const image = { data: 'AQIDBA==', mimeType: 'image/png' };
      registry.handleEvent(makeSessionEvent('tool_execution_start', 's1', { toolCallId: 'read-image', toolName: 'read', args: { path: '/image.png' } }));
      registry.handleEvent(
        makeSessionEvent('tool_execution_end', 's1', {
          toolCallId: 'read-image',
          result: {
            content: [
              { type: 'text', text: 'Read image file [image/png]' },
              { type: 'image', ...image },
            ],
            structuredContent: { type: 'image', ...image, note: 'Read image file [image/png]' },
          },
        }),
      );

      expect(registry.sessions['s1'].toolExecutions['read-image']).toMatchObject({
        status: 'completed',
        result: 'Read image file [image/png]',
        data: { type: 'image', ...image, note: 'Read image file [image/png]' },
      });
    });

    it('toolResult message_end overwrites execution result with canonical data', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(
        makeSessionEvent('tool_execution_start', 's1', {
          toolCallId: 'tc1',
          toolName: 'read',
          args: { path: '/foo' },
        }),
      );
      registry.handleEvent(
        makeSessionEvent('tool_execution_end', 's1', {
          toolCallId: 'tc1',
          result: 'streaming result',
        }),
      );
      // toolResult message arrives with canonical result
      registry.handleEvent(
        makeSessionEvent('message_end', 's1', {
          message: {
            role: 'toolResult',
            content: [{ type: 'tool_result', toolCallId: 'tc1', toolName: 'read', result: 'canonical result', images: [{ data: 'AQIDBA==', mimeType: 'image/png' }] }],
          },
        }),
      );
      const exec = registry.sessions['s1'].toolExecutions['tc1'];
      expect(exec.status).toBe('completed');
      expect(exec.result).toBe('canonical result');
      expect(exec.images).toEqual([{ data: 'AQIDBA==', mimeType: 'image/png' }]);
    });

    it('rebuildToolExecutions populates from message history', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions['s1'];
      session.messages = [
        { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'tc1', toolName: 'bash', args: {} }] },
        { role: 'toolResult', content: [{ type: 'tool_result', toolCallId: 'tc1', toolName: 'bash', result: 'output' }] },
        { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'tc2', toolName: 'read', args: { path: '/x' } }] },
        {
          role: 'toolResult',
          content: [{ type: 'tool_result', toolCallId: 'tc2', toolName: 'read', result: 'file content', images: [{ data: 'AQIDBA==', mimeType: 'image/webp' }] }],
        },
      ];
      registry.rebuildToolExecutions(session);
      expect(session.toolExecutions['tc1']).toBeDefined();
      expect(session.toolExecutions['tc1'].status).toBe('completed');
      expect(session.toolExecutions['tc1'].result).toBe('output');
      expect(session.toolExecutions['tc2']).toBeDefined();
      expect(session.toolExecutions['tc2'].result).toBe('file content');
      expect(session.toolExecutions['tc2'].images).toEqual([{ data: 'AQIDBA==', mimeType: 'image/webp' }]);
    });
  });

  describe('Event Routing — Compaction', () => {
    it('auto_compaction_start sets isCompacting to true', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('auto_compaction_start', 's1', { reason: 'threshold' }));
      expect(registry.sessions['s1'].isCompacting).toBe(true);
    });

    it('auto_compaction_end sets isCompacting to false', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('auto_compaction_start', 's1', { reason: 'threshold' }));
      registry.handleEvent(
        makeSessionEvent('auto_compaction_end', 's1', {
          result: {},
          aborted: false,
          willRetry: false,
        }),
      );
      expect(registry.sessions['s1'].isCompacting).toBe(false);
    });

    it('replaces a compacted transcript from the server without changing the draft', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.sessions.s1.messages = [makeUserMessage('before')];
      registry.sessions.s1.draftText = 'Unsent draft';
      registry.handleEvent(makeSessionEvent('auto_compaction_start', 's1', { reason: 'manual' }));
      registry.handleEvent(makeSessionEvent('auto_compaction_end', 's1', { result: {}, aborted: false, willRetry: false }));
      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        cursor: 1,
        state: {
          sessionId: 's1',
          sessionFile: undefined,
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: [],
          isStreaming: false,
          isCompacting: false,
          autoCompactionEnabled: false,
          messageCount: 1,
        },
        messages: [makeUserMessage('compacted')],
      });

      expect(registry.sessions.s1.messages.map((message) => message.content[0])).toEqual([{ type: 'text', text: 'compacted' }]);
      expect(registry.sessions.s1.draftText).toBe('Unsent draft');
    });
  });

  describe('Event Routing — Tree Navigation', () => {
    it('tree_navigation_start marks the session navigating and summarizing', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('tree_navigation_start', 's1', { targetId: 'u1', summarizing: true }));
      expect(registry.sessions['s1'].isNavigatingTree).toBe(true);
      expect(registry.sessions['s1'].treeNavigationSummarizing).toBe(true);
    });

    it('tree_navigation_end clears navigation state', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('tree_navigation_start', 's1', { targetId: 'u1', summarizing: true }));
      registry.handleEvent(makeSessionEvent('tree_navigation_end', 's1', {}));
      expect(registry.sessions['s1'].isNavigatingTree).toBe(false);
      expect(registry.sessions['s1'].treeNavigationSummarizing).toBe(false);
    });
  });

  describe('Event Routing — Reconnect', () => {
    it('buffered_events processes each sub-event through handleEvent', () => {
      registry.addSession('s1', '/path', 'proj');
      const msg = makeAssistantMessage('buffered msg');
      registry.handleEvent({
        type: 'buffered_events',
        sessionId: 's1',
        events: [
          { type: 'agent_start', sessionId: 's1', cursor: 1 },
          { type: 'message_end', sessionId: 's1', cursor: 2, message: msg } as any,
          { type: 'agent_end', sessionId: 's1', cursor: 3 },
          { type: 'agent_settled', sessionId: 's1', cursor: 4 },
        ],
      });
      const session = registry.sessions['s1'];
      expect(session.messages).toHaveLength(1);
      expect(session.messages[0]).toEqual(msg);
      expect(session.status).toBe('idle');
      expect(session.isStreaming).toBe(false);
    });

    it('full_resync replaces canonical session state, preserves client metadata, and resets transient runtime fields', () => {
      registry.addSession('s1', '/path', 'proj');
      const before = registry.sessions['s1'];
      before.draftText = 'keep my unsent text';
      before.needsAttention = true;
      before.restoreMode = 'full_resync_cursor_stale';
      before.isRestoring = true;
      before.contextUsage = { percent: 42, contextWindow: 128_000 };
      before.lifetimeCostUsd = 12.34;
      before.usageBreakdown = {
        tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      };
      before.gitBranch = 'feature/resync';
      const workspaceRow: WorkspaceInfo = {
        path: '/path',
        name: 'proj',
        nature: 'agent',
        shortcutCount: 2,
        favorite: false,
        archived: false,
        tags: [],
        missing: false,
        activeSessionCount: 0,
        externalProcessCount: 0,
      };
      before.workspace = workspaceRow;
      before.pendingSteeringMessages.push('pending');
      before.conflictingProcesses = [{ pid: 1234, command: 'pi' }];
      before.bashExecutions = {
        'bash-in-flight': {
          id: 'bash-in-flight',
          command: 'sleep 30',
          excludeFromContext: true,
          output: 'starting…',
          status: 'running',
        },
      };
      before.lastBotActivityTimestamp = '2026-04-04T12:00:00.000Z';
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      expect(registry.sessions['s1'].isStreaming).toBe(true);

      const messages: Array<PimoteAgentMessage> = [makeUserMessage('Hello'), makeAssistantMessage('Hi there')];
      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: { provider: 'anthropic', id: 'claude-4', name: 'Claude 4' },
          thinkingLevel: 'high',
          availableThinkingLevels: ['off', 'minimal', 'low', 'medium', 'high'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: '/sessions/s1.jsonl',
          sessionId: 's1',
          autoCompactionEnabled: true,
          messageCount: 2,
        },
        messages,
      });
      const session = registry.sessions['s1'];
      expect(session.isStreaming).toBe(false);
      expect(session.status).toBe('idle');
      expect(session.model).toEqual({ provider: 'anthropic', id: 'claude-4', name: 'Claude 4' });
      expect(session.thinkingLevel).toBe('high');
      expect(session.autoCompactionEnabled).toBe(true);
      expect(session.messageCount).toBe(2);
      expect(session.sessionFile).toBe('/sessions/s1.jsonl');
      expect(session.messages).toEqual(messages);
      expect(session.firstMessage).toBe('Hello');
      expect(session.draftText).toBe('keep my unsent text');
      expect(session.restoreMode).toBe('full_resync_cursor_stale');
      expect(session.isRestoring).toBe(true);
      expect(session.contextUsage).toEqual({ percent: 42, contextWindow: 128_000 });
      expect(session.lifetimeCostUsd).toBe(12.34);
      expect(session.usageBreakdown).toEqual({
        tokens: { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 },
        cost: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 },
      });
      expect(session.gitBranch).toBe('feature/resync');
      // The workspace pointer is client-owned linkage — the server-authoritative
      // rebuild must carry it, same class as the draft.
      expect(session.workspace).toBe(workspaceRow);
      expect(session.needsAttention).toBe(false);
      expect(session.pendingSteeringMessages).toEqual(['pending']);
      before.pendingSteeringMessages.push('stale mutation');
      expect(session.pendingSteeringMessages).toEqual(['pending']);
      expect(session.conflictingProcesses).toEqual([]);
      expect(session.bashExecutions).toEqual({});
      expect(session.lastBotActivityTimestamp).toBeNull();
    });

    it('full_resync clears widgetCards like panelCards (no ghost carry-over)', () => {
      registry.addSession('s1', '/path', 'proj');
      const before = registry.sessions['s1'];
      before.panelCards = [{ id: 'subagents:test-review', header: { title: 'test-review' } }];
      before.widgetCards = { 'widget:status': { id: 'widget:status', header: { title: 'Status' }, body: [] } };

      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'default',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: true,
          messageCount: 0,
        },
        messages: [],
      });

      const session = registry.sessions['s1'];
      expect(session.panelCards).toEqual([]);
      expect(session.widgetCards).toEqual({});
    });

    it('full_resync preserves cleared metadata and a queue snapshot, then later snapshots replace them', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.updateMeta('s1', { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
      registry.sessions.s1.pendingSteeringMessages = ['queued before reconnect'];

      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: false,
          messageCount: 0,
        },
        messages: [],
      });

      let session = registry.sessions.s1;
      expect(session.contextUsage).toBeNull();
      expect(session.lifetimeCostUsd).toBe(0);
      expect(session.gitBranch).toBeNull();
      expect(session).not.toHaveProperty('usageBreakdown');
      expect(session.pendingSteeringMessages).toEqual(['queued before reconnect']);

      const breakdown = {
        tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4 },
      };
      registry.updateMeta('s1', {
        gitBranch: 'feature/reconnected',
        contextUsage: { percent: 18, contextWindow: 64_000 },
        lifetimeCostUsd: 8.5,
        usageBreakdown: breakdown,
      });
      registry.handleEvent(makeSessionEvent('queue_update', 's1', { steering: ['authoritative queue'], followUp: [] }));

      session = registry.sessions.s1;
      expect(session.gitBranch).toBe('feature/reconnected');
      expect(session.contextUsage).toEqual({ percent: 18, contextWindow: 64_000 });
      expect(session.lifetimeCostUsd).toBe(8.5);
      expect(session.usageBreakdown).toEqual(breakdown);
      expect(session.pendingSteeringMessages).toEqual(['authoritative queue']);

      registry.updateMeta('s1', { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 });
      registry.handleEvent(makeSessionEvent('queue_update', 's1', { steering: [], followUp: ['follow-up'] }));
      session = registry.sessions.s1;
      expect(session.gitBranch).toBeNull();
      expect(session.contextUsage).toBeNull();
      expect(session.lifetimeCostUsd).toBe(0);
      expect(session).not.toHaveProperty('usageBreakdown');
      expect(session.pendingSteeringMessages).toEqual([]);
    });

    it('full_resync during restore keeps the same session identity and viewed navigation', () => {
      registry.addSession('s1', '/path', 'proj');
      const toViewed = vi.fn();
      registry.setViewNavigator({ toViewed });
      registry.switchTo('s1');
      registry.clearViewNavigation();
      registry.handleEvent(makeSessionEvent('session_restore', 's1', { mode: 'full_resync_cursor_stale', status: 'started' }));

      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: false,
          messageCount: 0,
        },
        messages: [],
      });

      expect(registry.viewedSessionId).toBe('s1');
      expect(registry.sessions.s1.sessionId).toBe('s1');
      expect(registry.sessions.s1.restoreMode).toBe('full_resync_cursor_stale');
      expect(registry.sessions.s1.isRestoring).toBe(true);
      expect(toViewed).toHaveBeenCalledTimes(1);
    });
  });

  describe('Needs Attention', () => {
    it('agent_end with willRetry does NOT set needsAttention on a non-viewed session', () => {
      registry.addSession('s1', '/path/a', 'a');
      registry.addSession('s2', '/path/b', 'b');
      registry.switchTo('s1');
      registry.handleEvent(makeSessionEvent('agent_start', 's2'));
      registry.handleEvent(makeSessionEvent('agent_end', 's2', { willRetry: true }));
      expect(registry.sessions['s2'].needsAttention).toBe(false);
    });

    it('agent_settled does NOT set needsAttention when session IS the viewed session', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.switchTo('s1');
      registry.handleEvent(makeSessionEvent('agent_start', 's1'));
      registry.handleEvent(makeSessionEvent('agent_end', 's1'));
      registry.handleEvent(makeSessionEvent('agent_settled', 's1'));
      expect(registry.sessions['s1'].needsAttention).toBe(false);
    });

    it('marks a settled background session and clears the mark when viewed', () => {
      registry.addSession('s1', '/path/a', 'a');
      registry.addSession('s2', '/path/b', 'b');
      registry.switchTo('s1');
      registry.handleEvent(makeSessionEvent('agent_start', 's2'));
      registry.handleEvent(makeSessionEvent('agent_end', 's2'));
      registry.handleEvent(makeSessionEvent('agent_settled', 's2'));
      expect(registry.sessions['s2'].needsAttention).toBe(true);
      registry.switchTo('s2');
      expect(registry.sessions['s2'].needsAttention).toBe(false);
    });
  });

  describe('First Message Tracking', () => {
    it('captures the first user message and keeps it after later messages', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: makeUserMessage('First question') }));
      expect(registry.sessions['s1'].firstMessage).toBe('First question');

      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: makeUserMessage('Second question') }));
      expect(registry.sessions['s1'].firstMessage).toBe('First question');
    });
  });

  describe('replaceSessionWithFresh', () => {
    afterEach(() => {
      vi.restoreAllMocks();
      for (const id of ['stale', 'fresh']) {
        if (sessionRegistry.sessions[id]) {
          sessionRegistry.removeSession(id);
        }
        connection.removeSubscribedSession(id);
      }
      sessionRegistry.goHome();
    });

    it('reuses the running replacement on re-entry instead of creating a second fresh session', async () => {
      sessionRegistry.addSession('stale', '/repos/x', 'x');
      const send = vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
        if (cmd.type === 'open_session') {
          return { id: 'open', success: true, data: { sessionId: 'fresh', workspacePath: '/repos/x' } };
        }
        return { id: cmd.id ?? 'x', success: false };
      });

      const first = replaceSessionWithFresh('stale');
      const second = replaceSessionWithFresh('stale');
      await Promise.all([first, second]);
      await new Promise((resolve) => {
        setTimeout(resolve, 0);
      });

      // One fresh session created, one user-level detach of the old id — the
      // double-fire left no stray runtime behind.
      expect(send.mock.calls.filter(([cmd]) => cmd.type === 'open_session')).toHaveLength(1);
      expect(send.mock.calls.filter(([cmd]) => cmd.type === 'detach_session' && (cmd as any).sessionId === 'stale')).toHaveLength(1);
    });
  });

  describe('Session Conflict', () => {
    it('session_conflict event populates conflictingProcesses on the target session', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent({
        type: 'session_conflict',
        sessionId: 's1',
        processes: [
          { pid: 1234, command: 'node /usr/bin/pi' },
          { pid: 5678, command: 'node pi-coding-agent' },
        ],
      });
      const session = registry.sessions['s1'];
      expect(session.conflictingProcesses).toHaveLength(2);
      expect(session.conflictingProcesses[0].pid).toBe(1234);
      expect(session.conflictingProcesses[1].pid).toBe(5678);
    });

    it('session_conflict event for unknown sessionId is ignored', () => {
      expect(() =>
        registry.handleEvent({
          type: 'session_conflict',
          sessionId: 'unknown',
          processes: [{ pid: 99, command: 'pi' }],
        }),
      ).not.toThrow();
    });

    it('clearConflict() resets conflictingProcesses to empty', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent({
        type: 'session_conflict',
        sessionId: 's1',
        processes: [{ pid: 1234, command: 'pi' }],
      });
      expect(registry.sessions['s1'].conflictingProcesses).toHaveLength(1);
      registry.clearConflict('s1');
      expect(registry.sessions['s1'].conflictingProcesses).toEqual([]);
    });

    it('clearConflict() for unknown sessionId does not throw', () => {
      expect(() => registry.clearConflict('nonexistent')).not.toThrow();
    });

    it('subsequent session_conflict events replace previous conflicts', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.handleEvent({
        type: 'session_conflict',
        sessionId: 's1',
        processes: [{ pid: 1111, command: 'pi' }],
      });
      registry.handleEvent({
        type: 'session_conflict',
        sessionId: 's1',
        processes: [
          { pid: 2222, command: 'pi' },
          { pid: 3333, command: 'pi' },
        ],
      });
      const session = registry.sessions['s1'];
      expect(session.conflictingProcesses).toHaveLength(2);
      expect(session.conflictingProcesses[0].pid).toBe(2222);
    });
  });

  describe('Session Removal', () => {
    it('removing the viewed session switches to a remaining session', () => {
      registry.addSession('s1', '/path/a', 'a');
      registry.addSession('s2', '/path/b', 'b');
      registry.switchTo('s1');
      expect(registry.viewedSessionId).toBe('s1');
      registry.removeSession('s1');
      expect(registry.sessions['s1']).toBeUndefined();
      expect(registry.viewedSessionId).toBe('s2');
    });
  });

  describe('Pending Steering Messages', () => {
    it('pendingSteeringMessages initializes as empty array', () => {
      registry.addSession('s1', '/path', 'proj');
      expect(registry.sessions['s1'].pendingSteeringMessages).toEqual([]);
    });

    it('setDraftText persists and signals text for an unmounted background session', () => {
      registry.addSession('s1', '/path/one', 'one');
      registry.addSession('s2', '/path/two', 'two');
      registry.switchTo('s1');
      const beforeSeq = editorTextRequest.seq;

      registry.setDraftText('s2', 'background text');

      expect(registry.sessions.s2.draftText).toBe('background text');
      expect(registry.sessions.s1.draftText).toBe('');
      expect(editorTextRequest).toMatchObject({ sessionId: 's2', text: 'background text', seq: beforeSeq + 1 });
      editorTextRequest.sessionId = '';
      editorTextRequest.text = '';
      editorTextRequest.seq = 0;
    });

    it('queue_update replaces optimistic pending messages with the authoritative steering snapshot', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.pendingSteeringMessages = ['stale optimistic message'];
      const steering = ['first pending', 'second pending'];

      registry.handleEvent(makeSessionEvent('queue_update', 's1', { steering, followUp: ['follow-up only'] }));

      expect(session.pendingSteeringMessages).toEqual(steering);
      steering.push('mutated event payload');
      expect(session.pendingSteeringMessages).toEqual(['first pending', 'second pending']);
    });

    it('queue_update clears pending steering without changing the draft or lifecycle', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.pendingSteeringMessages = ['queued'];
      session.draftText = 'keep draft';
      session.isStreaming = true;
      session.status = 'working';

      registry.handleEvent(makeSessionEvent('queue_update', 's1', { steering: [], followUp: [] }));

      expect(session.pendingSteeringMessages).toEqual([]);
      expect(session.draftText).toBe('keep draft');
      expect(session.isStreaming).toBe(true);
      expect(session.status).toBe('working');
    });

    it("queued_drafts_restored prepends this client's messages to its draft", () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.draftText = 'keep draft';

      registry.handleEvent(makeSessionEvent('queued_drafts_restored', 's1', { steering: ['queued a'], followUp: ['later'] }));

      expect(session.draftText).toBe('queued a\nlater\nkeep draft');
    });

    it('queued_drafts_restored with no messages leaves the draft unchanged', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.draftText = 'keep draft';

      registry.handleEvent(makeSessionEvent('queued_drafts_restored', 's1', { steering: [], followUp: [] }));

      expect(session.draftText).toBe('keep draft');
    });

    it('queued_drafts_restored adds one joining newline before the latest draft', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.draftText = 'latest draft';

      registry.handleEvent(makeSessionEvent('queued_drafts_restored', 's1', { steering: ['recovered'], followUp: [] }));

      expect(session.draftText).toBe('recovered\nlatest draft');
    });

    it('consumed message_end does not remove an identical message left in the authoritative queue', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions.s1;
      session.pendingSteeringMessages = ['same text', 'same text'];
      // The SDK emits the remaining queue before starting the consumed user message.
      registry.handleEvent(makeSessionEvent('queue_update', 's1', { steering: ['same text'], followUp: [] }));

      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'user' }));
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: makeUserMessage('same text') }));

      expect(session.pendingSteeringMessages).toEqual(['same text']);
    });

    it('reconciliation: non-matching user message does not remove pending entries', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions['s1'];
      session.pendingSteeringMessages.push('fix the bug');

      registry.handleEvent(
        makeSessionEvent('message_end', 's1', {
          message: makeUserMessage('something completely different'),
        }),
      );

      expect(session.pendingSteeringMessages).toEqual(['fix the bug']);
    });

    it('reconciliation: assistant message does not affect pending steering messages', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions['s1'];
      session.pendingSteeringMessages.push('fix the bug');

      registry.handleEvent(
        makeSessionEvent('message_end', 's1', {
          message: makeAssistantMessage('I fixed the bug'),
        }),
      );

      expect(session.pendingSteeringMessages).toEqual(['fix the bug']);
    });

    it('reconciliation: empty pending list is unaffected by user message_end', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions['s1'];

      registry.handleEvent(
        makeSessionEvent('message_end', 's1', {
          message: makeUserMessage('hello'),
        }),
      );

      expect(session.pendingSteeringMessages).toEqual([]);
    });

    it('full_resync carries the latest pendingSteeringMessages snapshot', () => {
      registry.addSession('s1', '/path', 'proj');
      const session = registry.sessions['s1'];
      session.pendingSteeringMessages.push('pending message');

      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: false,
          messageCount: 0,
        },
        messages: [],
      });

      expect(registry.sessions['s1'].pendingSteeringMessages).toEqual(['pending message']);
    });
  });

  // Optimistic user message convergence (multi-observer)
  //
  // The composer appends the sent text before the server round-trip
  // (addOptimisticUserMessage) under a clientMessageId. The server stamps a
  // started prompt's user echo with that id; the composer drops the entry
  // when the prompt will not echo it. These tests pin whether each client
  // converges to the server-authoritative transcript order.
  describe('Optimistic user message convergence (multi-observer)', () => {
    function textsOf(sessionId: string): Array<string> {
      const session = registry.sessions[sessionId];
      return session.messages.map((m) => m.content.find((c: any) => c.type === 'text')?.text ?? '');
    }

    function userEcho(sessionId: string, text: string, clientMessageId?: string): Array<PimoteEvent> {
      const stamp = clientMessageId !== undefined ? { clientMessageId } : {};
      return [makeSessionEvent('message_start', sessionId, { role: 'user', ...stamp }), makeSessionEvent('message_end', sessionId, { message: makeUserMessage(text), ...stamp })];
    }

    function replayUserMessage(sessionId: string, text: string, clientMessageId?: string): void {
      for (const event of userEcho(sessionId, text, clientMessageId)) {
        registry.handleEvent(event);
      }
    }

    function replayAssistantMessage(sessionId: string, text: string): void {
      registry.handleEvent(makeSessionEvent('message_start', sessionId, { role: 'assistant' }));
      registry.handleEvent(makeSessionEvent('message_end', sessionId, { message: makeAssistantMessage(text) }));
    }

    it('single sender: the stamped echo replaces the optimistic entry exactly once', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'my message', 'c1');

      replayUserMessage('s1', 'my message', 'c1');

      expect(textsOf('s1')).toEqual(['my message']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
      expect(registry.sessions['s1'].streamingMessage).toBeNull();
    });

    it('the stamped echo replaces its entry even when pi rewrote the text', () => {
      // Input handlers and template expansion can change the text pi records.
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'typed text', 'c1');

      replayUserMessage('s1', 'typed text, rewritten by an input handler', 'c1');

      expect(textsOf('s1')).toEqual(['typed text, rewritten by an input handler']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('two senders: the other client\u2019s echo inserts ahead of the pending entry, own echo replaces it \u2014 server order preserved', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'message from B', 'b1');

      // Wire order for B: A\u2019s user message (stamped with A\u2019s id), then B\u2019s.
      replayUserMessage('s1', 'message from A', 'a1');
      expect(textsOf('s1')).toEqual(['message from A', 'message from B']);
      expect(registry.sessions['s1'].optimisticEntries).toHaveLength(1);

      replayUserMessage('s1', 'message from B', 'b1');
      expect(textsOf('s1')).toEqual(['message from A', 'message from B']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('a foreign echo with the same text does not consume the own entry', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'same words', 'mine');

      replayUserMessage('s1', 'same words', 'theirs');

      expect(textsOf('s1')).toEqual(['same words', 'same words']);
      expect(registry.sessions['s1'].optimisticEntries).toHaveLength(1);
    });

    it('reconnect replay: buffered_events replaces the pending optimistic entry once', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'sent right before the drop', 'c1');

      registry.handleEvent({
        type: 'buffered_events',
        sessionId: 's1',
        events: userEcho('s1', 'sent right before the drop', 'c1') as any,
      });

      expect(textsOf('s1')).toEqual(['sent right before the drop']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('full resync replaces the whole transcript: an unreconciled optimistic entry is dropped, not duplicated', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'dropped by the server race', 'c1');

      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: false,
          messageCount: 0,
        },
        messages: [makeUserMessage('real message')],
      });

      expect(textsOf('s1')).toEqual(['real message']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('a dropped entry (prompt queued) leaves no stale copy; its later unstamped echo appends once', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'steered', 'c1');
      registry.dropOptimisticUserMessage('s1', 'c1');
      expect(textsOf('s1')).toEqual([]);

      replayAssistantMessage('s1', 'the reply');
      replayUserMessage('s1', 'steered');

      expect(textsOf('s1')).toEqual(['the reply', 'steered']);
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('a prompt that never echoes does not pin later messages above the bottom', () => {
      // Regression: a never-echoed entry used to stay at the front of the
      // queue, so every later turn inserted above it and the newest turn
      // appeared to vanish on each message_end.
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'consumed by an input handler', 'c1');
      registry.dropOptimisticUserMessage('s1', 'c1');
      registry.addOptimisticUserMessage('s1', 'run the bench', 'c2');
      replayUserMessage('s1', 'run the bench', 'c2');

      for (const turn of ['turn 1', 'turn 2', 'turn 3']) {
        replayAssistantMessage('s1', turn);
      }

      expect(textsOf('s1')).toEqual(['run the bench', 'turn 1', 'turn 2', 'turn 3']);
    });

    it('assistant echo orders ahead of a still-pending optimistic entry', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'pending', 'c1');

      replayAssistantMessage('s1', 'the reply');

      expect(textsOf('s1')).toEqual(['the reply', 'pending']);
      expect(registry.sessions['s1'].optimisticEntries).toHaveLength(1);
    });

    it('the own echo does not kill an in-flight assistant streaming placeholder', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'mine', 'c1');

      registry.handleEvent(makeSessionEvent('message_start', 's1', { role: 'assistant' }));
      expect(registry.sessions['s1'].streamingMessage?.role).toBe('assistant');

      replayUserMessage('s1', 'mine', 'c1');

      expect(registry.sessions['s1'].streamingMessage?.role).toBe('assistant');
      expect(registry.sessions['s1'].optimisticEntries).toEqual([]);
    });

    it('queued_drafts_restored restores the composer and leaves the transcript alone', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'started prompt', 'c1');

      registry.handleEvent(makeSessionEvent('queued_drafts_restored', 's1', { steering: ['queued but aborted'], followUp: [] }));

      expect(textsOf('s1')).toEqual(['started prompt']);
      expect(registry.sessions['s1'].optimisticEntries).toHaveLength(1);
      expect(registry.sessions['s1'].draftText).toBe('queued but aborted');
    });
  });

  describe('Fork entry ids', () => {
    function streamMessage(sessionId: string, message: PimoteAgentMessage): void {
      registry.handleEvent(makeSessionEvent('message_start', sessionId, { role: message.role }));
      registry.handleEvent(makeSessionEvent('message_end', sessionId, { message }));
    }

    it('assigns ids to streamed messages from the tail, even when compaction shortened the server view', () => {
      registry.addSession('s1', '/path', 'proj');
      streamMessage('s1', makeUserMessage('old question'));
      streamMessage('s1', makeAssistantMessage('old answer'));
      registry.handleEvent(makeSessionEvent('agent_end', 's1', { messageEntryIds: ['e-old-q', 'e-old-a'] }));
      // Compaction replaces the old messages with a summary in the server's
      // context view; the client keeps its full history.
      streamMessage('s1', makeUserMessage('new question'));
      streamMessage('s1', makeAssistantMessage('new answer'));
      // Pending prompt sent after the run: never persisted yet.
      registry.addOptimisticUserMessage('s1', 'pending', 'c1');

      registry.handleEvent(makeSessionEvent('agent_end', 's1', { messageEntryIds: ['summary', 'e-new-q', 'e-new-a'] }));

      expect(registry.sessions['s1'].messages.map((m) => m.entryId)).toEqual(['e-old-q', 'e-old-a', 'e-new-q', 'e-new-a', undefined]);
    });

    it('keeps a custom row ahead of the optimistic prompt that follows it on the server', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.addOptimisticUserMessage('s1', 'question', 'c1');
      const notice = { role: 'custom', content: [{ type: 'text', text: 'notice' }] } as const;
      registry.handleEvent(makeSessionEvent('custom_entry', 's1', { message: notice }));
      registry.handleEvent(makeSessionEvent('message_end', 's1', { message: makeUserMessage('question'), clientMessageId: 'c1' }));
      streamMessage('s1', makeAssistantMessage('answer'));
      registry.handleEvent(makeSessionEvent('agent_end', 's1', { messageEntryIds: ['notice-id', 'question-id', 'answer-id'] }));

      expect(registry.sessions.s1.messages.map(({ role, entryId }) => ({ role, entryId }))).toEqual([
        { role: 'custom', entryId: 'notice-id' },
        { role: 'user', entryId: 'question-id' },
        { role: 'assistant', entryId: 'answer-id' },
      ]);
    });

    it('stops at a message whose id disagrees instead of shifting ids onto the wrong messages', () => {
      registry.addSession('s1', '/path', 'proj');
      streamMessage('s1', makeUserMessage('q'));
      registry.sessions['s1'].messages[0].entryId = 'e-unexpected';
      streamMessage('s1', makeAssistantMessage('a'));

      registry.handleEvent(makeSessionEvent('agent_end', 's1', { messageEntryIds: ['e-q', 'e-a'] }));

      expect(registry.sessions['s1'].messages.map((m) => m.entryId)).toEqual(['e-unexpected', 'e-a']);
    });
  });

  describe('Mid-run full resync', () => {
    function resync(extra: Record<string, unknown>): void {
      registry.handleEvent({
        type: 'full_resync',
        sessionId: 's1',
        state: {
          model: null,
          thinkingLevel: 'off',
          isStreaming: true,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 's1',
          autoCompactionEnabled: false,
          messageCount: 1,
        },
        messages: [
          {
            role: 'assistant',
            content: [{ type: 'tool_call', toolCallId: 'tc-1', toolName: 'bash', args: { command: 'ls' } }],
          },
        ],
        ...extra,
      } as any);
    }

    it('keeps the in-flight message live: later deltas extend its last block', () => {
      registry.addSession('s1', '/path', 'proj');
      resync({ streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'half a ' }] } });

      registry.handleEvent(makeSessionEvent('message_update', 's1', { subtype: 'delta', contentIndex: 0, content: { type: 'text', text: 'sentence' } }));

      const session = registry.sessions['s1'];
      expect(session.streamingKey).not.toBeNull();
      expect(session.streamingMessage?.content).toEqual([{ type: 'text', text: 'half a sentence', streaming: true }]);
    });

    it('tracks tool calls still running, so their output and result apply', () => {
      registry.addSession('s1', '/path', 'proj');
      resync({ runningToolCallIds: ['tc-1'] });

      registry.handleEvent(makeSessionEvent('tool_execution_update', 's1', { toolCallId: 'tc-1', content: 'file.txt\n' }));

      expect(registry.sessions['s1'].toolExecutions['tc-1']).toMatchObject({ name: 'bash', args: { command: 'ls' }, status: 'running', partialResult: 'file.txt\n' });
    });
  });

  describe('Session Replacement', () => {
    it('replaceSession re-keys the session entry with clean state', () => {
      registry.addSession('old-id', '/home/user/project', 'project');
      const old = registry.sessions['old-id'];
      old.model = { provider: 'test', id: 'model-1', name: 'Test Model' };
      old.thinkingLevel = 'high';
      old.autoCompactionEnabled = true;
      old.gitBranch = 'main';
      old.contextUsage = { percent: 77, contextWindow: 64_000 };
      old.lifetimeCostUsd = 9.87;
      old.usageBreakdown = {
        tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4 },
      };
      old.pendingSteeringMessages = ['must not revive'];
      old.messages = [makeUserMessage('hello'), makeAssistantMessage('hi')];
      old.messageKeys = ['msg-0', 'msg-1'];
      old.firstMessage = 'hello';
      old.messageCount = 2;
      old.status = 'working';
      old.downloads = [{ id: 'old-download', filename: 'old.txt', sizeBytes: 1, href: '/d/old-download' }];

      registry.replaceSession('old-id', 'new-id', '/home/user/project', 'project');

      // Old entry should be gone
      expect(registry.sessions['old-id']).toBeUndefined();

      // New entry should exist with clean state
      const newSession = registry.sessions['new-id'];
      expect(newSession).toBeDefined();
      expect(newSession.sessionId).toBe('new-id');
      expect(newSession.workspacePath).toBe('/home/user/project');
      expect(newSession.workspaceName).toBe('project');
      // Clean state
      expect(newSession.messages).toEqual([]);
      expect(newSession.messageKeys).toEqual([]);
      expect(newSession.firstMessage).toBeUndefined();
      expect(newSession.messageCount).toBe(0);
      expect(newSession.status).toBe('idle');
      expect(newSession.toolExecutions).toEqual({});
      expect(newSession.streamingMessage).toBeNull();
      expect(newSession.draftText).toBe('');
      expect(newSession.pendingSteeringMessages).toEqual([]);
      expect(newSession.contextUsage).toBeNull();
      expect(newSession.lifetimeCostUsd).toBeNull();
      expect(newSession).not.toHaveProperty('usageBreakdown');
      expect(newSession.downloads).toEqual([]);
      // Preserved from old session
      expect(newSession.model).toEqual({ provider: 'test', id: 'model-1', name: 'Test Model' });
      expect(newSession.thinkingLevel).toBe('high');
      expect(newSession.autoCompactionEnabled).toBe(true);
      expect(newSession.gitBranch).toBe('main');
    });

    it('replacement followed by resync keeps new usage and queue clean and ignores removed-id events', () => {
      registry.addSession('old-id', '/home/user/project', 'project');
      const old = registry.sessions['old-id'];
      old.contextUsage = { percent: 91, contextWindow: 32_000 };
      old.lifetimeCostUsd = 4.56;
      old.usageBreakdown = {
        tokens: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4, total: 10 },
        cost: { input: 0.1, output: 0.2, cacheRead: 0.3, cacheWrite: 0.4 },
      };
      old.pendingSteeringMessages = ['removed queue'];
      old.gitBranch = 'preserve branch';

      registry.replaceSession('old-id', 'new-id', '/home/user/project', 'project');
      registry.handleEvent({
        type: 'full_resync',
        sessionId: 'new-id',
        state: {
          model: null,
          thinkingLevel: 'off',
          availableThinkingLevels: ['off'],
          isStreaming: false,
          isCompacting: false,
          sessionFile: undefined,
          sessionId: 'new-id',
          autoCompactionEnabled: false,
          messageCount: 0,
        },
        messages: [],
      });

      expect(registry.sessions['new-id'].contextUsage).toBeNull();
      expect(registry.sessions['new-id'].lifetimeCostUsd).toBeNull();
      expect(registry.sessions['new-id']).not.toHaveProperty('usageBreakdown');
      expect(registry.sessions['new-id'].pendingSteeringMessages).toEqual([]);
      expect(registry.sessions['new-id'].gitBranch).toBe('preserve branch');

      registry.handleEvent(makeSessionEvent('queue_update', 'old-id', { steering: ['stale'], followUp: [] }));
      registry.handleEvent(makeSessionEvent('full_resync', 'old-id', { messages: [] }));
      registry.updateMeta('old-id', { gitBranch: 'stale', contextUsage: { percent: 1, contextWindow: 1 }, lifetimeCostUsd: 1 });
      expect(registry.sessions['old-id']).toBeUndefined();
      expect(registry.sessions['new-id'].pendingSteeringMessages).toEqual([]);
      expect(registry.sessions['new-id'].lifetimeCostUsd).toBeNull();
    });

    it('replaceSession updates viewedSessionId when old session was viewed', () => {
      registry.addSession('old-id', '/home/user/project', 'project');
      registry.switchTo('old-id');
      expect(registry.viewedSessionId).toBe('old-id');

      registry.replaceSession('old-id', 'new-id', '/home/user/project', 'project');

      expect(registry.viewedSessionId).toBe('new-id');
    });

    it('replaceSession does not change viewedSessionId when old session was not viewed', () => {
      registry.addSession('other', '/home/user/other', 'other');
      registry.addSession('old-id', '/home/user/project', 'project');
      registry.switchTo('other');

      registry.replaceSession('old-id', 'new-id', '/home/user/project', 'project');

      expect(registry.viewedSessionId).toBe('other');
    });

    it('replaceSession is a no-op for unknown old session ID', () => {
      registry.addSession('existing', '/home/user/project', 'project');
      registry.replaceSession('nonexistent', 'new-id', '/home/user/project', 'project');

      // Nothing changed
      expect(registry.sessions['existing']).toBeDefined();
      expect(registry.sessions['new-id']).toBeUndefined();
    });

    it('isActiveSession reflects the new ID after replacement', () => {
      registry.addSession('old-id', '/home/user/project', 'project');
      expect(registry.isActiveSession('old-id')).toBe(true);

      registry.replaceSession('old-id', 'new-id', '/home/user/project', 'project');

      expect(registry.isActiveSession('old-id')).toBe(false);
      expect(registry.isActiveSession('new-id')).toBe(true);
    });
  });

  describe('File downloads', () => {
    const offered = {
      id: 'opaque-1',
      filename: 'report.pdf',
      sizeBytes: 42,
      href: '/d/opaque-1',
    };

    it('reduces an offered download update to the owning session snapshot', () => {
      registry.addSession('s1', '/workspace/project', 'project');
      registry.handleEvent({ type: 'download_update', sessionId: 's1', cause: 'offered', offeredDownloadId: offered.id, downloads: [offered] });
      expect(registry.sessions['s1'].downloads).toEqual([offered]);
    });

    it('replaces the full snapshot for restored, consumed, and revoked causes', () => {
      registry.addSession('s1', '/workspace/project', 'project');
      registry.handleEvent({ type: 'download_update', sessionId: 's1', cause: 'restored', downloads: [offered] });
      registry.handleEvent({ type: 'download_update', sessionId: 's1', cause: 'consumed', downloads: [] });
      expect(registry.sessions['s1'].downloads).toEqual([]);
      registry.handleEvent({ type: 'download_update', sessionId: 's1', cause: 'revoked', downloads: [offered] });
      expect(registry.sessions['s1'].downloads).toEqual([offered]);
    });

    it('keeps download snapshots isolated between sessions', () => {
      registry.addSession('s1', '/workspace/one', 'one');
      registry.addSession('s2', '/workspace/two', 'two');
      registry.handleEvent({ type: 'download_update', sessionId: 's1', cause: 'offered', offeredDownloadId: offered.id, downloads: [offered] });
      expect(registry.sessions['s2'].downloads).toEqual([]);
    });

    it('forwards the typed update to the presentation coordinator after reducing its owning snapshot', () => {
      const onDownloadUpdate = vi.fn(() => {
        expect(registry.sessions['s1'].downloads).toEqual([offered]);
      });
      registry = new SessionRegistry(onDownloadUpdate);
      registry.addSession('s1', '/workspace/project', 'project');
      const update = { type: 'download_update' as const, sessionId: 's1', cause: 'offered' as const, offeredDownloadId: offered.id, downloads: [offered] };

      registry.handleEvent(update);

      expect(onDownloadUpdate).toHaveBeenCalledTimes(1);
      expect(onDownloadUpdate).toHaveBeenCalledWith(update);
    });
  });

  describe('Native bash executions', () => {
    it('starts a transient execution with running state and caller correlation ID', () => {
      registry.addSession('s1', '/path', 'proj');

      registry.startBash('s1', {
        id: 'bash-1',
        command: 'printf hello',
        excludeFromContext: false,
      });

      expect(registry.sessions['s1'].bashExecutions).toEqual({
        'bash-1': {
          id: 'bash-1',
          command: 'printf hello',
          excludeFromContext: false,
          output: '',
          status: 'running',
        },
      });
    });

    it('appends identified output deltas to the matching execution', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'printf hello', excludeFromContext: false });
      registry.updateBash('s1', { id: 'bash-1', delta: 'hello' });
      registry.updateBash('s1', { id: 'bash-1', delta: String.raw`\n` });

      expect(registry.sessions['s1'].bashExecutions['bash-1'].output).toBe(String.raw`hello\n`);
    });

    it('does not split a Unicode character at the live bash output limit', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'printf hello', excludeFromContext: false });
      const prefix = 'a'.repeat(MAX_BASH_LIVE_OUTPUT_BYTES - 7);
      registry.updateBash('s1', { id: 'bash-1', delta: prefix });
      registry.updateBash('s1', { id: 'bash-1', delta: '😀😀' });

      expect(registry.sessions['s1'].bashExecutions['bash-1']).toMatchObject({ output: `${prefix}😀`, outputTruncated: true });
    });

    it('applies an id-less update to the sole running bash and drops ambiguous updates', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'one', excludeFromContext: false });
      registry.updateBash('s1', { delta: 'one output' });
      expect(registry.sessions['s1'].bashExecutions['bash-1'].output).toBe('one output');

      registry.startBash('s1', { id: 'bash-2', command: 'two', excludeFromContext: true });
      expect(() => registry.updateBash('s1', { delta: 'ambiguous' })).not.toThrow();
      expect(() => registry.updateBash('s1', { id: 'unknown', delta: 'unmatched' })).not.toThrow();
      expect(registry.sessions['s1'].bashExecutions['bash-1'].output).toBe('one output');
      expect(registry.sessions['s1'].bashExecutions['bash-2'].output).toBe('');
    });

    it('finalizes an execution with the native result and moves it to a bashExecution message', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'false', excludeFromContext: true });
      registry.updateBash('s1', { id: 'bash-1', delta: String.raw`failed\n` });
      registry.completeBash('s1', 'bash-1', {
        output: String.raw`failed\n`,
        exitCode: 1,
        cancelled: false,
        truncated: true,
        fullOutputPath: '/tmp/bash-output.log',
      });

      expect(registry.sessions['s1'].bashExecutions['bash-1']).toBeUndefined();
      expect(registry.sessions['s1'].messages).toContainEqual(
        expect.objectContaining({
          role: 'bashExecution',
          command: 'false',
          output: String.raw`failed\n`,
          exitCode: 1,
          cancelled: false,
          truncated: true,
          fullOutputPath: '/tmp/bash-output.log',
          excludeFromContext: true,
        }),
      );
      expect(registry.sessions['s1'].messageKeys).toHaveLength(registry.sessions['s1'].messages.length);

      // The response is canonical; a duplicated update that arrives afterward
      // must not resurrect transient state or append output twice.
      registry.updateBash('s1', { id: 'bash-1', delta: 'late duplicate' });
      expect(registry.sessions['s1'].bashExecutions['bash-1']).toBeUndefined();
      expect(registry.sessions['s1'].messages[0]).toMatchObject({ output: String.raw`failed\n` });
    });

    it('promotes a cancelled native result without converting it into a generic error', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'sleep 30', excludeFromContext: false });

      registry.completeBash('s1', 'bash-1', {
        output: 'stopped',
        cancelled: true,
        truncated: false,
      });

      expect(registry.sessions['s1'].messages).toContainEqual(
        expect.objectContaining({
          role: 'bashExecution',
          command: 'sleep 30',
          output: 'stopped',
          cancelled: true,
          truncated: false,
        }),
      );
      expect(registry.sessions['s1'].bashExecutions['bash-1']).toBeUndefined();
    });

    it('retains a dispatch failure as an error-state transient without adding context', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.startBash('s1', { id: 'bash-1', command: 'pwd', excludeFromContext: false });

      registry.failBash('s1', 'bash-1', 'WebSocket closed');
      registry.updateBash('s1', { id: 'bash-1', delta: 'late output' });

      expect(registry.sessions['s1'].bashExecutions['bash-1']).toMatchObject({
        id: 'bash-1',
        command: 'pwd',
        status: 'error',
        error: 'WebSocket closed',
        output: '',
      });
      expect(registry.sessions['s1'].messages).toEqual([]);
    });

    it('clears all transient executions without changing persisted messages', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.sessions['s1'].messages = [{ role: 'user', content: [{ type: 'text', text: 'keep' }] }];
      registry.sessions['s1'].bashExecutions = {
        'bash-1': {
          id: 'bash-1',
          command: 'sleep 1',
          excludeFromContext: false,
          output: '',
          status: 'running',
        },
      };

      registry.clearBash('s1');

      expect(registry.sessions['s1'].bashExecutions).toEqual({});
      expect(registry.sessions['s1'].messages).toHaveLength(1);
    });

    it('reduces a live bash update event through the public event boundary', () => {
      registry.addSession('s1', '/path', 'proj');
      registry.sessions['s1'].bashExecutions = {
        'bash-1': {
          id: 'bash-1',
          command: 'printf hello',
          excludeFromContext: false,
          output: '',
          status: 'running',
        },
      };

      registry.handleEvent({ type: 'bash_execution_update', sessionId: 's1', id: 'bash-1', delta: 'hello' });

      expect(registry.sessions['s1'].bashExecutions['bash-1'].output).toBe('hello');
    });
  });
});

describe('conversation working directory', () => {
  let registry: SessionRegistry;

  beforeEach(() => {
    registry = new SessionRegistry();
    registry.addSession('root', '/grouping/project', 'project');
    registry.switchTo('root');
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses runtime snapshots and clears an omitted cwd instead of falling back to grouping', () => {
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root', '/actual/root'), messages: [] });
    expect(registry.viewedConversation?.cwd).toBe('/actual/root');
    expect(registry.viewedConversation?.workspacePath).toBe('/grouping/project');

    registry.setSessionWorkspace('root', '/another/group');
    expect(registry.viewedConversation?.cwd).toBe('/actual/root');
    registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root', '/actual/restored') });
    expect(registry.viewedConversation?.cwd).toBe('/actual/restored');

    registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root') });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root', '') });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root', '/actual/new') });
    registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root'), messages: [] });
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root', '/actual/new') });
    registry.handleEvent({ type: 'connection_restored', sessionId: 'root' });
    expect(registry.viewedConversation?.cwd).toBeNull();
  });

  it('uses get_state for a replaced root and clears cwd omitted by an older server', async () => {
    registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root', '/actual/old'), messages: [] });
    registry.replaceSession('root', 'replacement', '/grouping/project', 'project');
    expect(registry.viewedConversation?.cwd).toBeNull();

    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'state', success: true, data: { state: makeRuntimeState('replacement', '/actual/replacement') } });
    await registry.sendSurfaceCommand('replacement', { type: 'get_state' });
    expect(registry.viewedConversation?.cwd).toBe('/actual/replacement');

    send.mockResolvedValue({ id: 'state', success: true, data: { state: makeRuntimeState('replacement') } });
    await registry.sendSurfaceCommand('replacement', { type: 'get_state' });
    expect(registry.viewedConversation?.cwd).toBeNull();
  });

  it.each(['incremental', 'full', 'omitted'] as const)('ignores an older get_state after a newer %s restore', async (restore) => {
    registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root', '/actual/current'), messages: [] });
    let resolveState!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          resolveState = resolve;
        }),
    );
    const pending = registry.sendSurfaceCommand('root', { type: 'get_state' });

    if (restore === 'full') {
      registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root', '/actual/new'), messages: [] });
    } else if (restore === 'incremental') {
      registry.handleEvent({ type: 'connection_restored', sessionId: 'root', state: makeRuntimeState('root', '/actual/current') });
    } else {
      registry.handleEvent({ type: 'connection_restored', sessionId: 'root' });
    }
    resolveState({ id: 'state', success: true, data: { state: makeRuntimeState('root', '/actual/stale') } });
    await pending;
    expect(registry.viewedConversation?.cwd).toBe(restore === 'full' ? '/actual/new' : restore === 'incremental' ? '/actual/current' : null);
  });

  it('selects child runtime cwd, not topology or the parent workspace, across rebind and replay', async () => {
    registry.handleEvent({ type: 'full_resync', sessionId: 'root', state: makeRuntimeState('root', '/actual/root'), messages: [] });
    registry.handleEvent({
      type: 'subagent_snapshot',
      sessionId: 'root',
      sequence: 1,
      ready: true,
      rootCwd: '/topology/root',
      nodes: [
        {
          path: ['worker'],
          incarnation: 'inc-1',
          sessionId: 'child',
          state: 'running',
          cwd: '/topology/child',
          usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
          channels: [],
          waitingFor: [],
          hasSubgroup: false,
          held: false,
        },
      ],
    });
    const childSnapshot = (sessionId: string, incarnation: string, cwd?: string): PimoteEvent => ({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: sessionId,
      path: ['worker'],
      incarnation,
      viewCursor: 1,
      state: makeRuntimeState(sessionId, cwd),
      messages: [],
    });
    registry.handleEvent(childSnapshot('child', 'inc-1'));
    registry.selectSubagentView('root', ['worker']);
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent(childSnapshot('child', 'inc-1', '/actual/child'));
    expect(registry.viewedConversation?.cwd).toBe('/actual/child');
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 2,
      event: { type: 'connection_restored', sessionId: 'child', state: makeRuntimeState('child', '/actual/child-restored') },
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/child-restored');

    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 2,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc-1',
      oldSessionId: 'child',
      newSessionId: 'new-child',
    });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 3,
      event: { type: 'connection_restored', sessionId: 'child', state: makeRuntimeState('child', '/actual/stale-child') },
    });
    registry.handleEvent(childSnapshot('child', 'inc-1', '/actual/stale-child'));
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'state', success: true, data: { state: makeRuntimeState('child', '/actual/stale-child') } });
    await registry.sendSurfaceCommand('child', { type: 'get_state' });
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent(childSnapshot('new-child', 'inc-1', '/actual/new-child'));
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 4,
      event: { type: 'connection_restored', sessionId: 'child', state: makeRuntimeState('child', '/actual/stale-child') },
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/new-child');
    registry.selectSubagentView('root', null);
    expect(registry.viewedConversation?.cwd).toBe('/actual/root');
  });

  it.each(['snapshot', 'node_updated'] as const)('clears child cwd when %s discovers a replacement after reconnect', (update) => {
    const node = (sessionId: string): SubagentNodeSnapshot => ({
      path: ['worker'],
      incarnation: 'inc',
      sessionId,
      state: 'running',
      cwd: '/topology/not-runtime',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
    });
    const snapshot = (childSessionId: string, cwd: string): PimoteEvent => ({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId,
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 1,
      state: makeRuntimeState(childSessionId, cwd),
      messages: [],
    });
    registry.handleEvent({ type: 'subagent_snapshot', sessionId: 'root', sequence: 1, ready: true, nodes: [node('child')] });
    registry.handleEvent(snapshot('child', '/actual/old'));
    registry.selectSubagentView('root', ['worker']);
    if (update === 'snapshot') {
      registry.handleEvent({ type: 'subagent_snapshot', sessionId: 'root', sequence: 2, ready: true, nodes: [node('replacement')] });
    } else {
      registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 1, sequence: 2, kind: 'node_updated', node: node('replacement') });
    }
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent(snapshot('replacement', '/actual/replacement'));
    expect(registry.viewedConversation?.cwd).toBe('/actual/replacement');
  });

  it.each(['topology first', 'lease first'] as const)('uses the replacement generation when %s for the same child session', (order) => {
    const snapshot = (viewGeneration: string, cwd: string, viewCursor: number): PimoteEvent => ({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration,
      viewCursor,
      state: makeRuntimeState('child', cwd),
      messages: [],
    });
    const topology: PimoteEvent = {
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 1,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc',
      oldSessionId: 'child',
      newSessionId: 'child',
    };
    registry.handleEvent(snapshot('old-generation', '/actual/old', 10));
    registry.selectSubagentView('root', ['worker']);
    if (order === 'topology first') {
      registry.handleEvent(topology);
      expect(registry.viewedConversation?.cwd).toBe('/actual/old');
    }
    registry.handleEvent({
      type: 'subagent_view_generation',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'new-generation',
    });
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent(snapshot('old-generation', '/actual/stale', 100));
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'old-generation',
      viewCursor: 100,
      event: { type: 'connection_restored', sessionId: 'child', state: makeRuntimeState('child', '/actual/stale') },
    });
    expect(registry.viewedConversation?.cwd).toBeNull();

    registry.handleEvent(snapshot('new-generation', '/actual/new', 2));
    expect(registry.viewedConversation?.cwd).toBe('/actual/new');
    if (order === 'lease first') {
      registry.handleEvent(topology);
    }
    registry.handleEvent(snapshot('old-generation', '/actual/stale', 101));
    expect(registry.viewedConversation?.cwd).toBe('/actual/new');
  });

  it.each(['snapshot', 'node_updated', 'runtime_replaced'] as const)('keeps the viewed cwd until rebound after %s changes the topology', (kind) => {
    const node: SubagentNodeSnapshot = {
      path: ['worker'],
      incarnation: 'inc',
      sessionId: 'replacement',
      state: 'running',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
    };
    const view = { sessionId: 'root', path: ['worker'], incarnation: 'inc' };
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      ...view,
      childSessionId: 'child',
      viewGeneration: 'old',
      viewCursor: 1,
      state: makeRuntimeState('child', '/actual/old'),
      messages: [],
    });
    registry.selectSubagentView('root', ['worker']);
    if (kind === 'snapshot') {
      registry.handleEvent({ type: 'subagent_snapshot', sessionId: 'root', sequence: 1, ready: true, nodes: [node] });
    } else if (kind === 'node_updated') {
      registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 1, sequence: 1, kind, node });
    } else {
      registry.handleEvent({ type: 'subagent_event', ...view, cursor: 1, sequence: 1, kind, oldSessionId: 'child', newSessionId: 'replacement' });
    }
    expect(registry.viewedConversation?.cwd).toBe('/actual/old');
    registry.handleEvent({ type: 'subagent_view_generation', ...view, childSessionId: 'replacement', viewGeneration: 'new' });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      ...view,
      childSessionId: 'replacement',
      viewGeneration: 'new',
      viewCursor: 2,
      state: makeRuntimeState('replacement', '/actual/new'),
      messages: [],
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/new');
  });

  it('accepts a matching generation on incremental child restore', () => {
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'old-generation',
      viewCursor: 1,
      state: makeRuntimeState('child', '/actual/old'),
      messages: [],
    });
    registry.selectSubagentView('root', ['worker']);
    registry.handleEvent({
      type: 'subagent_view_generation',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'new-generation',
    });
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'new-generation',
      viewCursor: 2,
      event: { type: 'session_restore', sessionId: 'child', status: 'started', mode: 'incremental_replay' },
    });
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewGeneration: 'new-generation',
      viewCursor: 2,
      event: { type: 'connection_restored', sessionId: 'child', cursor: 2, state: makeRuntimeState('child', '/actual/restored') },
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/restored');
  });

  it('ignores an intermediate generation after consecutive same-ID replacements', () => {
    const view = { sessionId: 'root', childSessionId: 'child', path: ['worker'], incarnation: 'inc' };
    registry.handleEvent({ type: 'subagent_view_snapshot', ...view, viewGeneration: 'old', viewCursor: 1, state: makeRuntimeState('child', '/actual/old'), messages: [] });
    registry.selectSubagentView('root', ['worker']);
    registry.handleEvent({ type: 'subagent_view_generation', ...view, viewGeneration: 'intermediate' });
    registry.handleEvent({ type: 'subagent_view_generation', ...view, viewGeneration: 'latest' });
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      ...view,
      viewGeneration: 'intermediate',
      viewCursor: 2,
      state: makeRuntimeState('child', '/actual/intermediate'),
      messages: [],
    });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({ type: 'subagent_view_snapshot', ...view, viewGeneration: 'latest', viewCursor: 3, state: makeRuntimeState('child', '/actual/latest'), messages: [] });
    expect(registry.viewedConversation?.cwd).toBe('/actual/latest');
  });

  it('accepts a legacy snapshot after a connection change', () => {
    const view = { sessionId: 'root', childSessionId: 'child', path: ['worker'], incarnation: 'inc' };
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      ...view,
      viewGeneration: 'before-disconnect',
      viewCursor: 1,
      state: makeRuntimeState('child', '/actual/old'),
      messages: [],
    });
    registry.selectSubagentView('root', ['worker']);
    registry.prepareSubagentViewsForReconnect();
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({ type: 'subagent_view_snapshot', ...view, viewCursor: 0, state: makeRuntimeState('child', '/actual/legacy'), messages: [] });
    expect(registry.viewedConversation?.cwd).toBe('/actual/legacy');
  });

  it('keeps cwd unknown after an ambiguous same-ID replacement from an older server', () => {
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 1,
      state: makeRuntimeState('child', '/actual/old'),
      messages: [],
    });
    registry.selectSubagentView('root', ['worker']);
    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 1,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc',
      oldSessionId: 'child',
      newSessionId: 'child',
    });
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 2,
      state: makeRuntimeState('child', '/actual/unverified'),
      messages: [makeUserMessage('new transcript')],
    });
    expect(registry.viewedConversation?.cwd).toBeNull();
    expect(registry.viewedConversation?.messages).toEqual([makeUserMessage('new transcript')]);
    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc',
      oldSessionId: 'child',
      newSessionId: 'other',
    });
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'other',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 3,
      state: makeRuntimeState('other', '/actual/other'),
      messages: [],
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/other');
  });

  it('waits for the latest child when replacements arrive before a snapshot', () => {
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child-a',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 1,
      state: makeRuntimeState('child-a', '/actual/a'),
      messages: [],
    });
    registry.selectSubagentView('root', ['worker']);
    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 1,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc',
      oldSessionId: 'child-a',
      newSessionId: 'child-b',
    });
    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 2,
      sequence: 2,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc',
      oldSessionId: 'child-b',
      newSessionId: 'child-c',
    });
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child-b',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 2,
      state: makeRuntimeState('child-b', '/actual/b'),
      messages: [],
    });
    expect(registry.viewedConversation?.cwd).toBeNull();
    registry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child-c',
      path: ['worker'],
      incarnation: 'inc',
      viewCursor: 3,
      state: makeRuntimeState('child-c', '/actual/c'),
      messages: [],
    });
    expect(registry.viewedConversation?.cwd).toBe('/actual/c');
  });
});

describe('subagent child surface state', () => {
  function childState() {
    return {
      model: null,
      thinkingLevel: 'off',
      availableThinkingLevels: [],
      isStreaming: true,
      isCompacting: false,
      sessionFile: undefined,
      sessionId: 'child-session',
      autoCompactionEnabled: true,
      messageCount: 2,
    };
  }

  function childSnapshot(messages: Array<PimoteAgentMessage>, overrides: Record<string, unknown> = {}): PimoteEvent {
    return {
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child-session',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 3,
      state: childState(),
      messages,
      ...overrides,
    };
  }

  it('keeps the selected child open through a long socket interruption and resync', async () => {
    vi.useFakeTimers();
    class Socket {
      static readonly CONNECTING = 0;
      static readonly OPEN = 1;
      readyState = Socket.CONNECTING;
      onclose: (() => void) | null = null;
      close() {
        this.readyState = 3;
        this.onclose?.();
      }
    }
    vi.stubGlobal('WebSocket', Socket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
    try {
      sessionRegistry.addSession('root', '/workspace', 'workspace');
      sessionRegistry.handleEvent(childSnapshot([]));
      sessionRegistry.selectSubagentView('root', ['worker']);
      const notices: Array<unknown> = [];
      const unsubscribe = sessionRegistry.onSubagentViewClosed((notice) => notices.push(notice));
      connection.connect();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sessionRegistry.getSelectedSubagentPath('root')).toEqual(['worker']);
      expect(sessionRegistry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
      expect(notices).toEqual([]);
      sessionRegistry.handleEvent(childSnapshot([]));
      expect(sessionRegistry.getSelectedSubagentAttachment('root')?.path).toEqual(['worker']);
      unsubscribe();
    } finally {
      connection.disconnect();
      sessionRegistry.removeSession('root');
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('applies a snapshot from a rebuilt surface above the applied cursor', () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    registry.handleEvent(childSnapshot([], { viewCursor: 4, state: { ...childState(), isStreaming: true } }));
    registry.handleEvent(childSnapshot([], { viewCursor: 9, state: { ...childState(), isStreaming: false } }));
    expect(registry.getSubagentAttachment('root', ['worker'])?.isStreaming).toBe(false);
  });

  it('rehydrates child live messages and tool executions', () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    const messages: Array<PimoteAgentMessage> = [
      { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'call-1', toolName: 'read', args: { path: 'README.md' } }] },
      { role: 'toolResult', content: [{ type: 'tool_result', toolCallId: 'call-1', toolName: 'read', result: 'contents', data: { lines: 2 } }] },
      { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'call-2', toolName: 'bash', args: { command: 'pwd' } }] },
    ];
    registry.handleEvent(
      childSnapshot(messages, {
        streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'partial' }] },
        runningToolCallIds: ['call-2'],
      }),
    );

    const attachment = registry.getSubagentAttachment('root', ['worker']);
    expect(attachment?.streamingMessage?.content[0].text).toBe('partial');
    expect(attachment?.toolExecutions['call-1']).toMatchObject({ status: 'completed', result: 'contents', data: { lines: 2 } });
    expect(attachment?.toolExecutions['call-2']).toMatchObject({ status: 'running', name: 'bash', args: { command: 'pwd' } });
  });

  it('anchors viewedSurfaceSessionId to the viewed surface, not the root session', () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    expect(registry.viewedSurfaceSessionId).toBeNull();

    registry.switchTo('root');
    expect(registry.viewedSurfaceSessionId).toBe('root');

    registry.handleEvent(childSnapshot([]));
    registry.selectSubagentView('root', ['worker']);
    expect(registry.viewedSurfaceSessionId).toBe('child-session');

    registry.selectSubagentView('root', null);
    expect(registry.viewedSurfaceSessionId).toBe('root');
  });
});

describe('reconnect restore cleanup', () => {
  afterEach(() => {
    sessionRegistry.removeSession('restore-failed');
    sessionRegistry.removeSession('restore-retained');
    connection.removeSubscribedSession('restore-failed');
    connection.removeSubscribedSession('restore-retained');
  });

  it('removes only the failed session locally after a non-definitive restore failure', () => {
    sessionRegistry.addSession('restore-failed', '/repos/failing', 'failing');
    sessionRegistry.addSession('restore-retained', '/repos/retained', 'retained');
    connection.addSubscribedSession('restore-failed', '/repos/failing');
    connection.addSubscribedSession('restore-retained', '/repos/retained');

    connection.onSessionRestoreFailed?.('restore-failed');

    expect(sessionRegistry.sessions['restore-failed']).toBeUndefined();
    expect(connection.subscribedSessions.has('restore-failed')).toBe(false);
    expect(sessionRegistry.sessions['restore-retained']).toBeDefined();
    expect(connection.subscribedSessions.has('restore-retained')).toBe(true);
  });
});

function sessionWorkspace(path: string): WorkspaceInfo {
  return {
    path,
    name: path.split('/').at(-1)!,
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeSessionCount: 1,
    externalProcessCount: 0,
  };
}

function emitSessionOpened(socket: FakeWebSocket, sessionId: string, workspace: WorkspaceInfo): void {
  socket.receive({ type: 'session_opened', sessionId, workspace });
}

let eventSocket: FakeWebSocket | undefined;

function connectEventSocket(): FakeWebSocket {
  vi.stubGlobal('WebSocket', FakeWebSocket);
  vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
  vi.stubGlobal('navigator', {});
  connection.connect();
  eventSocket = FakeWebSocket.instances.at(-1)!;
  eventSocket.readyState = FakeWebSocket.OPEN;
  eventSocket.onopen!();
  return eventSocket;
}

afterEach(() => {
  if (eventSocket) {
    connection.disconnect();
    eventSocket.readyState = FakeWebSocket.CLOSED;
    eventSocket.onclose?.();
    eventSocket = undefined;
    FakeWebSocket.instances.length = 0;
    vi.unstubAllGlobals();
  }
});

describe('session_commands_changed', () => {
  it('replaces the cached commands after a resource reload', () => {
    const sessionId = 'commands-refresh';
    const commands = [{ name: 'skill:fresh-skill', description: 'Fresh skill', hasArgCompletions: false }];
    commandStore.setCommands(sessionId, [{ name: 'skill:old-skill', description: 'Old skill', hasArgCompletions: false }]);

    connectEventSocket().receive({ type: 'session_commands_changed', sessionId, commands });

    expect(commandStore.getCommands(sessionId)).toEqual(commands);
    commandStore.removeSession(sessionId);
  });
});

// Notification intent routing

describe('session_opened lifecycle push', () => {
  const workspace = sessionWorkspace('/repos/target');

  afterEach(() => {
    vi.restoreAllMocks();
    for (const id of ['opened-target', 'pending-placeholder', 'response-conflict']) {
      sessionRegistry.removeSession(id);
      connection.removeSubscribedSession(id);
    }
  });

  it('keeps a conflict banner sent after the response-owned initial snapshot', async () => {
    const socket = connectEventSocket();
    let resolveState!: (value: any) => void;
    let resolveMessages!: (value: any) => void;
    const stateSnapshot = new Promise<PimoteResponse>((resolve) => {
      resolveState = resolve;
    });
    const messagesSnapshot = new Promise<PimoteResponse>((resolve) => {
      resolveMessages = resolve;
    });
    const send = vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        return {
          id: 'open',
          success: true,
          data: {
            sessionId: 'response-conflict',
            workspacePath: '/repos/conflicted',
            workspace: { ...workspace, path: '/repos/conflicted', name: 'conflicted' },
          },
        };
      }
      if (cmd.type === 'get_state') {
        return stateSnapshot;
      }
      if (cmd.type === 'get_messages') {
        return messagesSnapshot;
      }
      if (cmd.type === 'get_session_meta') {
        return { id: 'meta', success: true, data: { meta: { gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 } } };
      }
      if (cmd.type === 'get_commands') {
        return { id: 'commands', success: true, data: { commands: [] } };
      }
      return { id: cmd.id ?? 'snapshot', success: false };
    });

    const response = await openNewSession('/repos/conflicted');
    expect(response).toMatchObject({ success: true, data: { sessionId: 'response-conflict' } });
    expect(send.mock.calls.some(([cmd]) => cmd.type === 'get_state')).toBe(true);
    expect(send.mock.calls.some(([cmd]) => cmd.type === 'get_messages')).toBe(true);

    socket.receive({
      type: 'session_conflict',
      sessionId: 'response-conflict',
      processes: [{ pid: 1234, command: 'pi' }],
    });

    resolveState({
      id: 'state',
      success: true,
      data: { state: { model: null, thinkingLevel: 'off', availableThinkingLevels: [], isStreaming: false, isCompacting: false, autoCompactionEnabled: false, messageCount: 0 } },
    });
    resolveMessages({ id: 'messages', success: true, data: { messages: [] } });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(sessionRegistry.sessions['response-conflict'].conflictingProcesses).toEqual([{ pid: 1234, command: 'pi' }]);
    expect(send.mock.calls.filter(([cmd]) => cmd.type === 'open_session')).toHaveLength(1);
  });

  it('attaches once without navigating or consuming a placeholder', async () => {
    const socket = connectEventSocket();
    const send = vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        return { id: 'open', success: true, data: { sessionId: 'opened-target', workspacePath: '/repos/target' } };
      }
      return { id: cmd.id ?? 'resource', success: false };
    });
    sessionRegistry.addSession('pending-placeholder', '/repos/new', 'new');
    sessionRegistry.switchTo('pending-placeholder');
    emitSessionOpened(socket, 'opened-target', workspace);
    emitSessionOpened(socket, 'opened-target', workspace);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(send.mock.calls.filter(([cmd]) => cmd.type === 'open_session')).toHaveLength(1);
    expect(sessionRegistry.viewedSessionId).toBe('pending-placeholder');
    expect(connection.subscribedSessions.get('opened-target')).toBe('/repos/target');
    expect(send.mock.calls.some(([cmd]) => cmd.type === 'view_session')).toBe(false);
  });

  it('keeps drafts and transcripts for an already attached target', async () => {
    const socket = connectEventSocket();
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => ({ id: 'response', success: command.type === 'open_session' }));
    expect(await openExistingSession('opened-target', workspace.path, { switchTo: false })).toBe(true);
    const target = sessionRegistry.sessions['opened-target'];
    target.draftText = 'unsent';
    target.messages = [makeUserMessage('history')];
    send.mockClear();

    socket.receive({ type: 'session_opened', sessionId: 'opened-target', workspace, features: ['cancel'] } satisfies SessionOpenedEvent);
    expect(send).not.toHaveBeenCalled();
    expect(target.features).toEqual(['cancel']);
    expect(target.draftText).toBe('unsent');
    expect(target.messages).toEqual([makeUserMessage('history')]);
  });
});

describe('parallel new sessions', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    for (const id of Object.keys(sessionRegistry.sessions)) {
      if (id.startsWith('parallel-') || id.startsWith('pending-') || id.startsWith('late-') || id.startsWith('failed-') || id === 'manager-target') {
        sessionRegistry.removeSession(id);
        connection.removeSubscribedSession(id);
      }
    }
    sessionRegistry.goHome();
  });

  it('seeds the pending selection from the advertised default and replaces its hints with live features', async () => {
    let finishOpen!: (response: PimoteResponse) => void;
    const reply = new Promise<PimoteResponse>((resolve) => {
      finishOpen = resolve;
    });
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => (command.type === 'open_session' ? reply : { id: 'view', success: true }));

    vi.spyOn(serverCapabilities, 'harnesses', 'get').mockReturnValue([
      { id: 'other', label: 'Other' },
      { id: 'custom-default', label: 'Custom Default', default: true, features: ['imageInput', 'cancel'] },
    ]);
    const opening = openNewSession('/repos/custom');
    expect(sessionRegistry.viewed?.features).toEqual(['imageInput', 'cancel']);
    expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/repos/custom' });

    const sessionId = 'parallel-custom';
    finishOpen({
      id: 'custom-open',
      success: true,
      data: { sessionId, initialSnapshot: { type: 'full_resync', sessionId, state: { ...makeRuntimeState(sessionId), features: ['cancel'] }, messages: [] } },
    });
    await opening;
    expect(sessionRegistry.viewedSessionId).toBe(sessionId);
    expect(sessionRegistry.viewed?.features).toEqual(['cancel']);
  });

  it('recovers a failed opening draft only when retrying the same workspace', async () => {
    const path = '/repos/failed-open';
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open', success: false, error: 'Unavailable' });
    const opening = openNewSession(path);
    sessionRegistry.setDraftText(sessionRegistry.viewedSessionId!, 'Draft for this workspace');
    await opening;

    const other = openNewSession('/repos/other');
    expect(sessionRegistry.viewed?.draftText).toBe('');
    await other;

    send.mockResolvedValue({ id: 'retry', success: true, data: { sessionId: 'parallel-retried' } });
    await openNewSession(path);
    expect(sessionRegistry.viewed?.draftText).toBe('Draft for this workspace');
  });

  it('uses the initial snapshot and session facts carried by the open response', async () => {
    const snapshot = {
      type: 'full_resync',
      sessionId: 'parallel-initial',
      cursor: 7,
      replayId: 'initial-buffer',
      state: {
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: true,
        messageCount: 1,
        sessionId: 'parallel-initial',
        cwd: '/actual/initial',
      },
      messages: [makeUserMessage('first message')],
    };
    const send = vi.spyOn(connection, 'send').mockResolvedValue({
      id: 'open',
      success: true,
      data: {
        sessionId: 'parallel-initial',
        workspacePath: '/repos/initial',
        meta: { gitBranch: 'main', contextUsage: null, lifetimeCostUsd: 1.5 },
        commands: [{ name: 'reload', description: 'Reload', hasArgCompletions: false }],
        initialSnapshot: snapshot,
      },
    });

    await openNewSession('/repos/initial');

    expect(sessionRegistry.sessions['parallel-initial'].messages).toEqual([makeUserMessage('first message')]);
    expect(connection.getRootCursor('parallel-initial')).toBe(7);
    expect(sessionRegistry.sessions['parallel-initial'].cwd).toBe('/actual/initial');
    expect(sessionRegistry.sessions['parallel-initial'].lifetimeCostUsd).toBe(1.5);
    expect(commandStore.getCommands('parallel-initial')).toEqual([{ name: 'reload', description: 'Reload', hasArgCompletions: false }]);
    expect(send.mock.calls[0]?.[0]).toMatchObject({ type: 'open_session' });
    expect(send.mock.calls.some(([command]) => ['get_state', 'get_messages', 'get_session_meta', 'get_commands'].includes(command.type))).toBe(false);
  });

  it('opens one Team board by id, restores the draft and authored posts, and closes only this user’s view', async () => {
    const uuid = '12345678-abcd-4321-bcda-432112345678';
    const team = { id: `team-${uuid}`, workspacePath: `team:${uuid}`, name: 'Release crew', members: [], workspaces: [], revision: 1 };
    const sessionId = connection.publicSessionId(team.id);
    const meta = { durable: true as const, team: true as const, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 };
    const snapshot = { type: 'full_resync' as const, sessionId, state: { ...makeRuntimeState(sessionId), sessionName: team.name }, messages: [] };
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_session') {
        expect(command).toMatchObject({ sessionId, workspacePath: team.workspacePath });
        sessionRegistry.handleEvent(snapshot);
        return { id: 'open', success: true, data: { sessionId, workspacePath: team.workspacePath, meta } };
      }
      return { id: 'ok', success: true };
    });
    await openTeam(team);
    expect(sessionRegistry.viewed).toMatchObject({ sessionId, sessionName: team.name, team: true, durable: true, model: null, workspace: null });
    const post = { ...makeAssistantMessage('Ready!'), entryId: 'post', author: { kind: 'agent' as const, name: 'Ada', id: 'ada', handle: 'ada' } };
    sessionRegistry.handleEvent({ type: 'message_end', sessionId, cursor: 1, message: post });
    expect(sessionRegistry.viewed?.messages).toEqual([post]);
    sessionRegistry.setDraftText(sessionId, 'Ship it');
    sessionRegistry.handleEvent({ ...snapshot, messages: [post] });
    connection.onSessionRestored!(sessionId, { sessionId, workspacePath: team.workspacePath, meta });
    expect(sessionRegistry.viewed).toMatchObject({ draftText: 'Ship it', team: true, messages: [post], isStreaming: false });
    await replaceSessionWithFresh(sessionId);
    expect(send.mock.calls.filter(([command]) => command.type === 'open_session')).toHaveLength(1);
    closeSession(sessionId);
    expect(send).toHaveBeenCalledWith({ type: 'detach_session', sessionId });
    expect(sessionRegistry.isActiveSession(sessionId)).toBe(false);
  });

  it('keeps the pinned Agent, history and in-flight answer across a reconnect', async () => {
    const sessionId = 'parallel-agent';
    const workspacePath = '/repos/ada';
    const meta = { durable: true as const, gitBranch: null, contextUsage: null, lifetimeCostUsd: 0 };
    const initialSnapshot = {
      type: 'full_resync' as const,
      sessionId,
      cursor: 3,
      replayId: 'agent',
      state: makeRuntimeState(sessionId),
      hasOlder: true,
      messages: [{ ...makeUserMessage('First question'), entryId: 'agent-entry-2' }, makeAssistantMessage('First answer')],
    };
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open', success: true, data: { sessionId, workspacePath, meta, initialSnapshot } });
    vi.spyOn(serverCapabilities, 'harnesses', 'get').mockReturnValue([{ id: 'external', label: 'External', default: true, features: ['imageInput'] }]);
    const opening = openNewSession(workspacePath, 'agent');
    expect(sessionRegistry.viewed?.durable).toBe(true);
    expect(sessionRegistry.viewed?.harnessId).toBeUndefined();
    await opening;
    expect(sessionRegistry.viewed?.durable).toBe(true);
    expect(sessionRegistry.viewed?.harnessId).toBeUndefined();
    expect(sessionRegistry.viewed?.messages).toEqual(initialSnapshot.messages);
    sessionRegistry.setDraftText(sessionId, 'My draft');

    connection.onSessionRestored!(sessionId, { sessionId, workspacePath, meta });
    sessionRegistry.handleEvent({
      ...initialSnapshot,
      state: { ...initialSnapshot.state, isStreaming: true },
      messages: [...initialSnapshot.messages, makeUserMessage('Second question')],
      streamingMessage: { role: 'assistant', content: [{ type: 'text', text: 'Second' }] },
    });
    const earlier = { ...makeUserMessage('Earlier'), entryId: 'agent-entry-1' };
    vi.mocked(connection.send)
      .mockResolvedValueOnce({
        id: 'before',
        success: true,
        data: { entries: [{ message: { ...makeUserMessage('Ear…'), entryId: earlier.entryId, deferred: true } }], hasOlder: false },
      })
      .mockResolvedValueOnce({ id: 'content', success: true, data: { entries: [{ message: earlier }], hasOlder: false } });
    const page = sessionRegistry.loadOlderMessages(sessionId);
    sessionRegistry.handleEvent(makeSessionEvent('message_update', sessionId, { contentIndex: 0, subtype: 'delta', content: { type: 'text', text: ' answer' } }));
    await page;
    expect(connection.send).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'get_transcript_window', sessionId, query: expect.objectContaining({ anchor: { kind: 'before', entryId: 'agent-entry-2' } }) }),
    );
    expect(sessionRegistry.viewed?.messages).toEqual([earlier, ...initialSnapshot.messages, makeUserMessage('Second question')]);
    expect(sessionRegistry.viewed?.hasOlder).toBe(false);
    expect(sessionRegistry.viewed).toMatchObject({
      sessionId,
      durable: true,
      draftText: 'My draft',
      isStreaming: true,
      streamingMessage: { content: [{ type: 'text', text: 'Second answer' }] },
    });
  });

  it('does not apply an initial snapshot for another session', async () => {
    sessionRegistry.addSession('parallel-other', '/repos/other', 'other');
    sessionRegistry.sessions['parallel-other'].messages = [makeUserMessage('original')];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'open_session') {
        return {
          id: 'open',
          success: true,
          data: {
            sessionId: 'parallel-new',
            initialSnapshot: {
              type: 'full_resync',
              sessionId: 'parallel-other',
              cursor: 9,
              replayId: 'other-buffer',
              state: makeRuntimeState('parallel-other'),
              messages: [makeUserMessage('wrong')],
            },
          },
        };
      }
      return { id: 'fallback', success: false };
    });

    await openNewSession('/repos/new');

    expect(sessionRegistry.sessions['parallel-other'].messages).toEqual([makeUserMessage('original')]);
    expect(sessionRegistry.sessions['parallel-new'].messages).toEqual([]);
    expect(connection.getRootCursor('parallel-other')).toBeUndefined();
  });

  it('reconciles parallel responses independently and preserves the viewed request', async () => {
    const resolvers: Array<(value: any) => void> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return { id: cmd.id ?? 'resource', success: false };
    });
    const first = openNewSession('/repos/same');
    const second = openNewSession('/repos/same');
    expect(Object.keys(sessionRegistry.sessions).filter((id) => id.startsWith('pending-'))).toHaveLength(2);
    resolvers[1]({ id: 'second', success: true, data: { sessionId: 'parallel-2', workspacePath: '/repos/same' } });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    resolvers[0]({ id: 'first', success: true, data: { sessionId: 'parallel-1', workspacePath: '/repos/same' } });
    await Promise.all([first, second]);
    expect(sessionRegistry.sessions['parallel-1']).toBeDefined();
    expect(sessionRegistry.sessions['parallel-2']).toBeDefined();
    expect(sessionRegistry.viewedSessionId).toBe('parallel-2');
  });

  it('attaches a same-workspace manager push before a slow local open settles', async () => {
    const socket = connectEventSocket();
    let resolveLocal!: (value: any) => void;
    let openCalls = 0;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        openCalls += 1;
        if (openCalls === 1) {
          return new Promise((resolve) => {
            resolveLocal = resolve;
          });
        }
        return { id: `open-${openCalls}`, success: true, data: { sessionId: 'manager-target', workspacePath: '/repos/target' } };
      }
      return { id: cmd.id ?? 'resource', success: false };
    });
    const local = openNewSession('/repos/target');
    emitSessionOpened(socket, 'manager-target', sessionWorkspace('/repos/target'));
    expect(openCalls).toBe(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', sessionId: 'manager-target' }));
    resolveLocal({ id: 'local-open', success: true, data: { sessionId: 'parallel-local', workspacePath: '/repos/target' } });
    await local;
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(openCalls).toBe(2);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', sessionId: 'manager-target' }));
  });

  it('restores the pre-open view after a rejected response without choosing another active session', async () => {
    sessionRegistry.addSession('failure-other', '/repos/other', 'other');
    sessionRegistry.addSession('failure-previous', '/repos/previous', 'previous');
    sessionRegistry.switchTo('failure-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open-failure', success: false, error: 'rejected' });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;

    await expect(opening).resolves.toMatchObject({ success: false, error: 'rejected' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBe('failure-previous');
    expect(toViewed).toHaveBeenLastCalledWith('failure-previous', { replace: true });
    expect(send).toHaveBeenCalledWith({ type: 'open_session', workspacePath: '/repos/new' });

    sessionRegistry.removeSession('failure-previous');
    sessionRegistry.removeSession('failure-other');
    sessionRegistry.goHome();
  });

  it('restores the pre-open view after a connection error and returns the caller-facing error', async () => {
    sessionRegistry.addSession('failed-connection-other', '/repos/other', 'other');
    sessionRegistry.addSession('failed-connection-previous', '/repos/previous', 'previous');
    sessionRegistry.switchTo('failed-connection-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockRejectedValue(new Error('socket closed'));
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;

    await expect(opening).resolves.toMatchObject({ success: false, error: 'socket closed' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBe('failed-connection-previous');
    expect(toViewed).toHaveBeenLastCalledWith('failed-connection-previous', { replace: true });
  });

  it('restores the pre-open view when success has no real session id', async () => {
    sessionRegistry.addSession('failed-no-id-other', '/repos/other', 'other');
    sessionRegistry.addSession('failed-no-id-previous', '/repos/previous', 'previous');
    sessionRegistry.switchTo('failed-no-id-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open-no-id', success: true, data: {} });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;

    await expect(opening).resolves.toMatchObject({ success: true, data: {} });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBe('failed-no-id-previous');
    expect(toViewed).toHaveBeenLastCalledWith('failed-no-id-previous', { replace: true });
  });

  it('keeps another parallel placeholder viewed when an earlier request fails', async () => {
    const resolvers: Array<(value: any) => void> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        return new Promise((resolve) => {
          resolvers.push(resolve);
        });
      }
      return { id: cmd.id ?? 'resource', success: false };
    });

    const first = openNewSession('/repos/first');
    const firstPlaceholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;
    const second = openNewSession('/repos/second');
    const secondPlaceholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-') && id !== firstPlaceholder)!;

    resolvers[0]({ id: 'first-failure', success: false, error: 'first rejected' });
    await expect(first).resolves.toMatchObject({ success: false, error: 'first rejected' });
    expect(sessionRegistry.sessions[firstPlaceholder]).toBeUndefined();
    expect(sessionRegistry.sessions[secondPlaceholder]).toBeDefined();
    expect(sessionRegistry.viewedSessionId).toBe(secondPlaceholder);

    resolvers[1]({ id: 'second-failure', success: false, error: 'second rejected' });
    await expect(second).resolves.toMatchObject({ success: false, error: 'second rejected' });
    expect(sessionRegistry.viewedSessionId).toBeNull();
  });

  it('does not override deliberate home navigation after failure', async () => {
    sessionRegistry.addSession('failed-home-previous', '/repos/previous', 'previous');
    sessionRegistry.switchTo('failed-home-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'home-failure', success: false, error: 'rejected' });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;
    sessionRegistry.goHome();
    toViewed.mockClear();

    await expect(opening).resolves.toMatchObject({ success: false, error: 'rejected' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(toViewed).not.toHaveBeenCalled();
  });

  it('does not override deliberate navigation to another session after failure', async () => {
    sessionRegistry.addSession('failed-other-previous', '/repos/previous', 'previous');
    sessionRegistry.addSession('failed-other-target', '/repos/target', 'target');
    sessionRegistry.switchTo('failed-other-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'other-failure', success: false, error: 'rejected' });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;
    sessionRegistry.switchTo('failed-other-target');
    toViewed.mockClear();

    await expect(opening).resolves.toMatchObject({ success: false, error: 'rejected' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBe('failed-other-target');
    expect(toViewed).not.toHaveBeenCalled();
  });

  it('goes home when the captured previous session is gone', async () => {
    sessionRegistry.addSession('failed-missing-other', '/repos/other', 'other');
    sessionRegistry.addSession('failed-missing-previous', '/repos/previous', 'previous');
    sessionRegistry.switchTo('failed-missing-previous');
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'missing-failure', success: false, error: 'rejected' });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;
    sessionRegistry.removeSession('failed-missing-previous');
    toViewed.mockClear();

    await expect(opening).resolves.toMatchObject({ success: false, error: 'rejected' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(toViewed).toHaveBeenLastCalledWith(null, { replace: true });
  });

  it('goes home when the open began from the dashboard', async () => {
    sessionRegistry.addSession('failed-dashboard-other', '/repos/other', 'other');
    sessionRegistry.goHome();
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });
    toViewed.mockClear();

    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'dashboard-failure', success: false, error: 'rejected' });
    const opening = openNewSession('/repos/new');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;

    await expect(opening).resolves.toMatchObject({ success: false, error: 'rejected' });

    expect(sessionRegistry.sessions[placeholder]).toBeUndefined();
    expect(sessionRegistry.viewedSessionId).toBeNull();
    expect(toViewed).toHaveBeenLastCalledWith(null, { replace: true });
  });

  it('returns a rejected open through newSessionInWorkspace', async () => {
    sessionRegistry.addSession('failed-caller', '/repos/caller', 'caller');
    sessionRegistry.switchTo('failed-caller');
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'caller-failure', success: false, error: 'caller rejected' });

    await expect(newSessionInWorkspace('failed-caller')).resolves.toMatchObject({ success: false, error: 'caller rejected' });
    expect(sessionRegistry.viewedSessionId).toBe('failed-caller');
  });

  it('closes a real session after a cancelled placeholder resolves late', async () => {
    const socket = connectEventSocket();
    const workspace = sessionWorkspace('/repos/late');
    let resolveOpen!: (value: any) => void;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        return new Promise((resolve) => {
          resolveOpen = resolve;
        });
      }
      return { id: cmd.id ?? 'resource', success: false };
    });
    const opening = openNewSession('/repos/late');
    const placeholder = Object.keys(sessionRegistry.sessions).find((id) => id.startsWith('pending-'))!;
    closeSession(placeholder);
    resolveOpen({ id: 'late-open', success: true, data: { sessionId: 'late-1', workspacePath: '/repos/late' } });
    await expect(opening).resolves.toMatchObject({ success: false, error: 'session_open_cancelled' });
    expect(sessionRegistry.sessions['late-1']).toBeUndefined();
    emitSessionOpened(socket, 'late-1', workspace);
    expect(sessionRegistry.sessions['late-1']).toBeUndefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'close_session', sessionId: 'late-1' }));
    expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'close_session', sessionId: placeholder }));

    socket.receive({ type: 'session_closed', sessionId: 'late-1' });
    emitSessionOpened(socket, 'late-1', workspace);
    expect(sessionRegistry.sessions['late-1']).toBeDefined();
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'open_session', sessionId: 'late-1' }));
    resolveOpen({ id: 'legitimate-open', success: true, data: { sessionId: 'late-1', workspacePath: '/repos/late' } });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(sessionRegistry.sessions['late-1'].restorable).toBe(true);
  });
});

describe('openExistingSession (deep link without a workspace path)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionRegistry.removeSession('s-deep');
    connection.removeSubscribedSession('s-deep');
    connection.removeSubscribedSession('s-workspace-patch');
  });

  it('records the workspace resolved by the server on the session and subscription', async () => {
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => ({
      id: cmd.id ?? 'test',
      success: cmd.type === 'open_session',
      data: cmd.type === 'open_session' ? { sessionId: 's-deep', workspacePath: '/repos/proj' } : undefined,
    }));

    const opened = await openExistingSession('s-deep', undefined, { switchTo: false });

    expect(opened).toBe(true);
    expect(sessionRegistry.sessions['s-deep'].workspacePath).toBe('/repos/proj');
    expect(sessionRegistry.sessions['s-deep'].workspaceName).toBe('proj');
    expect(connection.subscribedSessions.get('s-deep')).toBe('/repos/proj');
  });

  it('setSessionWorkspace() patches the workspace path and name only for known ids', () => {
    sessionRegistry.addSession('s-workspace-patch', '', 'Unknown');
    sessionRegistry.setSessionWorkspace('s-workspace-patch', '/repos/proj');
    expect(sessionRegistry.sessions['s-workspace-patch'].workspacePath).toBe('/repos/proj');
    expect(sessionRegistry.sessions['s-workspace-patch'].workspaceName).toBe('proj');

    expect(() => sessionRegistry.setSessionWorkspace('s-unknown', '/repos/proj')).not.toThrow();
  });
});

// Restored sessions keep their workspace row
//
// open_session on an existing session answers with the session's workspace row;
// the client binds it so the chip glyph keeps the workspace's nature and hub
// facts across an app restart (no session_opened event fires on restore).

describe('openExistingSession (workspace binding)', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionRegistry.removeSession('s-bind');
    connection.removeSubscribedSession('s-bind');
  });

  it('reopens a qualified remote session by ID and keeps its own harness through replay and reconnect', async ({ onTestFinished }) => {
    const remote = '627a0adc-1ab4-4352-9a6a-906bb6ef65ff';
    const sessionId = `${remote}~session`;
    const workspacePath = `/.pimote/${remote}/project`;
    const harness = { harnessId: 'external', harnessLabel: 'Remote agent' };
    vi.spyOn(serverCapabilities, 'harnesses', 'get').mockReturnValue([{ id: harness.harnessId, label: 'Local agent', features: ['shell'] }]);
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ id: 'open', success: true, data: { sessionId, workspacePath } });
    onTestFinished(() => {
      sessionRegistry.removeSession(sessionId);
      connection.removeSubscribedSession(sessionId);
    });

    await openExistingSession(sessionId, workspacePath, { switchTo: false, harness });
    expect(send).toHaveBeenCalledWith({ type: 'open_session', sessionId, workspacePath });
    expect(hasSessionFeature(sessionRegistry.sessions[sessionId], 'shell')).toBe(false);
    sessionRegistry.handleEvent({ type: 'full_resync', sessionId, state: { ...makeRuntimeState(sessionId), features: ['cancel'] }, messages: [] });
    sessionRegistry.handleEvent({ type: 'connection_restored', sessionId, state: makeRuntimeState(sessionId) });
    expect(sessionRegistry.sessions[sessionId]).toMatchObject({ ...harness, workspacePath, features: ['cancel'] });
  });

  it('binds the workspace row from the open_session response', async () => {
    const workspaceRow: WorkspaceInfo = {
      path: '/repos/agent',
      name: 'agent',
      nature: 'agent',
      shortcutCount: 2,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeSessionCount: 0,
      externalProcessCount: 0,
    };
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => {
      if (cmd.type === 'open_session') {
        sessionRegistry.handleEvent({ type: 'full_resync', sessionId: 's-bind', state: makeRuntimeState('s-bind', '/actual/reopened'), messages: [] });
      }
      return {
        id: cmd.id ?? 'test',
        success: cmd.type === 'open_session',
        data: cmd.type === 'open_session' ? { sessionId: 's-bind', workspacePath: '/repos/agent', workspace: workspaceRow } : undefined,
      };
    });

    const opened = await openExistingSession('s-bind', '/repos/agent', { switchTo: false });

    expect(opened).toBe(true);
    expect(sessionRegistry.sessions['s-bind'].workspace).toMatchObject({
      path: '/repos/agent',
      nature: 'agent',
      shortcutCount: 2,
    });
    expect(sessionRegistry.sessions['s-bind'].durable).toBe(true);
    expect(sessionRegistry.sessions['s-bind'].cwd).toBe('/actual/reopened');
  });
});

// Reconnect restore keeps its workspace row
//
// After a restart the connection store's restore loop owns the open_session
// calls; it delivers each response through connection.onSessionRestored. The
// registry rebinds the workspace row so the chip glyph keeps the workspace's nature
// and hub facts (restores emit no session_opened event).

describe('reconnect restore (connection.onSessionRestored)', () => {
  afterEach(() => {
    sessionRegistry.removeSession('s-hydrate');
    connection.removeSubscribedSession('s-hydrate');
  });

  it('binds the workspace row delivered for a hydrated session', () => {
    sessionRegistry.addSession('s-hydrate', '/repos/agent', 'agent');
    connection.addSubscribedSession('s-hydrate', '/repos/agent');
    expect(sessionRegistry.sessions['s-hydrate'].workspace).toBeNull();

    const workspaceRow: WorkspaceInfo = {
      path: '/repos/agent',
      name: 'agent',
      nature: 'agent',
      shortcutCount: 2,
      favorite: false,
      archived: false,
      tags: [],
      missing: false,
      activeSessionCount: 0,
      externalProcessCount: 0,
    };
    connection.onSessionRestored!('s-hydrate', { sessionId: 's-hydrate', workspacePath: '/repos/agent', workspace: workspaceRow });

    expect(sessionRegistry.sessions['s-hydrate'].durable).toBe(true);
    expect(sessionRegistry.sessions['s-hydrate'].workspace).toMatchObject({
      path: '/repos/agent',
      nature: 'agent',
      shortcutCount: 2,
    });
  });
});

// Restore rejected with session_not_found
//
// A session the server no longer knows (never persisted, pruned idle slot)
// must be deleted locally on every path that surfaces the rejection: the
// reconnect restore loop (connection.onSessionNotFound) and explicit
// openExistingSession calls on an already-tracked session.

describe('session_not_found cleanup', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    sessionRegistry.removeSession('s-orphan');
    connection.removeSubscribedSession('s-orphan');
  });

  it('openExistingSession drops an already-tracked orphan instead of keeping it', async () => {
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => ({
      id: cmd.id ?? 'test',
      success: false,
      error: cmd.type === 'open_session' ? 'session_not_found' : 'other',
    }));

    sessionRegistry.addSession('s-orphan', '/repos/proj', 'proj');
    connection.addSubscribedSession('s-orphan', '/repos/proj');
    // Sanity: the orphan is tracked before the open attempt.
    expect(sessionRegistry.sessions['s-orphan']).toBeDefined();

    const opened = await openExistingSession('s-orphan', '/repos/proj', { switchTo: false });

    expect(opened).toBe(false);
    expect(sessionRegistry.sessions['s-orphan']).toBeUndefined();
    expect(connection.subscribedSessions.has('s-orphan')).toBe(false);
  });

  it('a transient failure still keeps an already-tracked session', async () => {
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => ({
      id: cmd.id ?? 'test',
      success: false,
      error: cmd.type === 'open_session' ? 'internal_error' : 'other',
    }));

    sessionRegistry.addSession('s-orphan', '/repos/proj', 'proj');
    connection.addSubscribedSession('s-orphan', '/repos/proj');

    const opened = await openExistingSession('s-orphan', '/repos/proj', { switchTo: false });

    expect(opened).toBe(false);
    expect(sessionRegistry.sessions['s-orphan']).toBeDefined();
    expect(connection.subscribedSessions.has('s-orphan')).toBe(true);
  });

  it('an archived open drops the session from the restore set without deleting its local transcript', async () => {
    vi.spyOn(connection, 'send').mockImplementation(async (cmd: any) => ({
      id: cmd.id ?? 'test',
      success: false,
      error: cmd.type === 'open_session' ? 'session_archived' : 'other',
    }));

    sessionRegistry.addSession('s-archived', '/repos/proj', 'proj');
    connection.addSubscribedSession('s-archived', '/repos/proj');
    sessionRegistry.sessions['s-archived'].messages = [makeUserMessage('keep transcript')];

    const opened = await openExistingSession('s-archived', '/repos/proj', { switchTo: false });

    expect(opened).toBe(false);
    expect(sessionRegistry.sessions['s-archived'].messages).toEqual([makeUserMessage('keep transcript')]);
    expect(connection.subscribedSessions.has('s-archived')).toBe(false);
  });

  it('the reconnect-restore callback (connection.onSessionNotFound) deletes the orphan', () => {
    sessionRegistry.addSession('s-orphan', '/repos/proj', 'proj');
    connection.addSubscribedSession('s-orphan', '/repos/proj');

    connection.onSessionNotFound?.('s-orphan');

    expect(sessionRegistry.sessions['s-orphan']).toBeUndefined();
    expect(connection.subscribedSessions.has('s-orphan')).toBe(false);
  });
});

describe('reconnect restore attachment cache', () => {
  const sessionIds = [
    'cache-hydrated',
    'cache-reconnect',
    'cache-transient',
    'cache-not-found',
    'cache-removed',
    'cache-queued',
    'review-remote-close',
    'review-remote-old',
    'review-remote-new',
  ];
  const workspace = sessionWorkspace('/repos/cache');
  const flush = () =>
    new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
  const commands = (ws: FakeWebSocket): Array<Record<string, any>> => ws.sent.map((raw) => JSON.parse(raw));
  /** Deliver the connect burst's user_sessions_changed so the restore dispatch
   *  runs; an empty fresh set adopts the tab's local subscriptions. */
  const burst = (ws: FakeWebSocket): void => {
    ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions: [], fresh: true }) });
  };
  const openCommands = (ws: FakeWebSocket) => commands(ws).filter((command) => command.type === 'open_session');
  const respondToOpen = (ws: FakeWebSocket, response: { success: boolean; error?: string; data?: unknown }): void => {
    const open = openCommands(ws)[0];
    if (!open) {
      throw new Error('no open_session command');
    }
    ws.onmessage!({ data: JSON.stringify({ id: open.id, ...response }) });
  };
  const emitOpened = (ws: FakeWebSocket, sessionId: string): void => {
    emitSessionOpened(ws, sessionId, workspace);
  };

  beforeEach(() => {
    connection.disconnect();
    FakeWebSocket.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
    vi.stubGlobal('navigator', {});
    for (const sessionId of sessionIds) {
      sessionRegistry.removeSession(sessionId);
      connection.removeSubscribedSession(sessionId);
    }
  });

  afterEach(() => {
    const ws = FakeWebSocket.instances.at(-1);
    connection.disconnect();
    if (ws?.onclose) {
      ws.readyState = FakeWebSocket.CLOSED;
      ws.onclose();
    }
    for (const sessionId of sessionIds) {
      sessionRegistry.removeSession(sessionId);
      connection.removeSubscribedSession(sessionId);
    }
    vi.unstubAllGlobals();
  });

  it('keeps review open after a remote close or replacement event', () => {
    const toViewed = vi.fn();
    sessionRegistry.addSession('review-remote-close', workspace.path, workspace.name);
    sessionRegistry.switchTo('review-remote-close');
    sessionRegistry.setViewNavigator({ toViewed, followsSelection: () => false });
    connection.connect();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();

    ws.onmessage!({ data: JSON.stringify({ type: 'session_closed', sessionId: 'review-remote-close' }) });
    expect(sessionRegistry.sessions['review-remote-close']).toBeUndefined();
    expect(toViewed).not.toHaveBeenCalled();

    sessionRegistry.addSession('review-remote-old', workspace.path, workspace.name);
    sessionRegistry.switchTo('review-remote-old');
    toViewed.mockClear();
    ws.onmessage!({ data: JSON.stringify({ type: 'session_replaced', oldSessionId: 'review-remote-old', newSessionId: 'review-remote-new', workspace }) });
    expect(sessionRegistry.sessions['review-remote-old']).toBeUndefined();
    expect(sessionRegistry.sessions['review-remote-new']).toBeDefined();
    expect(toViewed).not.toHaveBeenCalled();
  });

  it('silently reattaches a subscribed session after archive rollback without replacing its draft', async () => {
    const sessionId = 'cache-hydrated';
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);
    connection.connect();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    const result = { success: true, data: { sessionId, workspacePath: workspace.path } };
    respondToOpen(ws, result);
    await flush();

    sessionRegistry.setDraftText(sessionId, 'unsent note');
    ws.sent = [];
    const restore = { data: JSON.stringify({ type: 'rotation_restore', sourceId: sessionId }) };
    ws.onmessage!(restore);
    expect(openCommands(ws)).toEqual([expect.objectContaining({ sessionId, workspacePath: workspace.path })]);
    respondToOpen(ws, result);
    await flush();
    expect(sessionRegistry.sessions[sessionId].draftText).toBe('unsent note');
    expect(commands(ws).some((command) => command.type === 'view_session')).toBe(false);

    connection.removeSubscribedSession(sessionId);
    ws.onmessage!(restore);
    expect(openCommands(ws)).toHaveLength(1);
  });

  it('caches a hydrated restore before duplicate manager lifecycle pushes', async () => {
    const sessionId = 'cache-hydrated';
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);

    connection.connect();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    respondToOpen(ws, { success: true, data: { sessionId, workspacePath: workspace.path, restoreMode: 'full_resync_no_cursor' } });
    await flush();

    emitOpened(ws, sessionId);
    emitOpened(ws, sessionId);
    await flush();

    expect(openCommands(ws)).toHaveLength(1);
    expect(commands(ws).filter((command) => command.type === 'get_state' || command.type === 'get_messages')).toHaveLength(0);
  });

  it('sends a restore again after disconnect clears the attachment cache', async () => {
    const sessionId = 'cache-reconnect';
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);

    connection.connect();
    const first = FakeWebSocket.instances.at(-1)!;
    first.readyState = FakeWebSocket.OPEN;
    first.onopen!();
    burst(first);
    respondToOpen(first, { success: true, data: { sessionId, workspacePath: workspace.path } });
    await flush();

    first.readyState = FakeWebSocket.CLOSED;
    first.onclose!();
    connection.connect();
    const second = FakeWebSocket.instances.at(-1)!;
    second.readyState = FakeWebSocket.OPEN;
    second.onopen!();
    burst(second);
    respondToOpen(second, { success: true, data: { sessionId, workspacePath: workspace.path } });
    await flush();
    emitOpened(second, sessionId);
    emitOpened(second, sessionId);
    await flush();

    expect(openCommands(second)).toHaveLength(1);
  });

  it.each([
    ['cache-transient', 'internal_error'],
    ['cache-not-found', 'session_not_found'],
  ] as const)('does not cache a %s restore failure (%s)', async (sessionId, error) => {
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);

    connection.connect();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    respondToOpen(ws, { success: false, error });
    await flush();

    emitOpened(ws, sessionId);
    await flush();

    expect(openCommands(ws)).toHaveLength(2);
  });

  it('does not cache a restore response that arrives after local removal', async () => {
    const sessionId = 'cache-removed';
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);

    connection.connect();
    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    burst(ws);
    sessionRegistry.removeSession(sessionId);
    connection.removeSubscribedSession(sessionId);
    respondToOpen(ws, { success: true, data: { sessionId, workspacePath: workspace.path } });
    await flush();

    expect(sessionRegistry.sessions[sessionId]).toBeUndefined();
    expect(connection.subscribedSessions.has(sessionId)).toBe(false);

    emitOpened(ws, sessionId);
    await flush();

    expect(openCommands(ws)).toHaveLength(2);
  });

  it('does not repopulate the cache when success is queued before socket drop', async () => {
    const sessionId = 'cache-queued';
    sessionRegistry.addSession(sessionId, workspace.path, workspace.name);
    connection.addSubscribedSession(sessionId, workspace.path);

    connection.connect();
    const first = FakeWebSocket.instances.at(-1)!;
    first.readyState = FakeWebSocket.OPEN;
    first.onopen!();
    burst(first);
    respondToOpen(first, { success: true, data: { sessionId, workspacePath: workspace.path } });
    first.readyState = FakeWebSocket.CLOSED;
    first.onclose!();
    await flush();

    connection.connect();
    const second = FakeWebSocket.instances.at(-1)!;
    second.readyState = FakeWebSocket.OPEN;
    second.onopen!();
    burst(second);
    emitOpened(second, sessionId);

    expect(openCommands(second)).toHaveLength(2);
  });
});

describe('routeNotificationIntent', () => {
  beforeEach(() => {
    connection.disconnect();
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
    vi.stubGlobal('navigator', {});
    connection.ready = false;
    connection.pendingAdopt = null;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    connection.pendingAdopt = null;
    connection.ready = false;
    connection.removeSubscribedSession('s-notification');
    connection.removeSubscribedSession('s-no-path-intent');
  });

  it('keeps an offline click only until the user switches profiles', async () => {
    await routeNotificationIntent({ sessionId: 's-notification', workspacePath: '/repos/proj' });

    expect(connection.pendingAdopt).toEqual({ sessionId: 's-notification', workspacePath: '/repos/proj' });
    connection.clearSubscribedSessions();
    expect(connection.pendingAdopt).toBeNull();
  });

  it('routes immediately without queueing when the socket is ready and the session is open', async () => {
    connection.ready = true;
    sessionRegistry.addSession('s-notification', '/repos/proj', 'proj');

    await routeNotificationIntent({ sessionId: 's-notification', workspacePath: '/repos/proj' });

    expect(connection.pendingAdopt).toBeNull();
    expect(sessionRegistry.viewed?.sessionId).toBe('s-notification');
  });

  it('resolves the workspace from subscribed sessions when the intent carries no workspacePath', async () => {
    connection.addSubscribedSession('s-no-path-intent', '/repos/proj');

    await routeNotificationIntent({ sessionId: 's-no-path-intent' });

    expect(connection.pendingAdopt).toEqual({ sessionId: 's-no-path-intent', workspacePath: '/repos/proj' });
  });
});

// Cold boot from a notification click
// The service worker opens /?sessionId=..&workspacePath=.. with no window clients
// around; +layout turns that into pendingAdopt before connect(). Pinned here:
// the intent must be consumed on the first successful open and routed to the
// session URL, not left on the dashboard.

describe('cold-boot notification adoption', () => {
  beforeEach(() => {
    connection.disconnect();
    FakeWebSocket.instances.length = 0;
    vi.stubGlobal('WebSocket', FakeWebSocket);
    vi.stubGlobal('location', { protocol: 'http:', host: 'localhost', href: 'http://localhost/' });
    vi.stubGlobal('navigator', {});
    connection.ready = false;
    connection.pendingAdopt = null;
  });

  afterEach(() => {
    connection.disconnect();
    vi.unstubAllGlobals();
    connection.pendingAdopt = null;
    connection.ready = false;
  });

  it('consumes pendingAdopt on connect and routes to the session URL', async () => {
    const toViewed = vi.fn();
    sessionRegistry.setViewNavigator({ toViewed });

    connection.pendingAdopt = { sessionId: 's-cold-boot', workspacePath: '/repos/proj' };
    connection.connect();

    const ws = FakeWebSocket.instances.at(-1)!;
    ws.readyState = FakeWebSocket.OPEN;
    ws.onopen!();
    ws.onmessage!({ data: JSON.stringify({ type: 'user_sessions_changed', sessions: [], fresh: true }) });
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(toViewed).toHaveBeenCalledWith('s-cold-boot', { replace: false });
    expect(connection.pendingAdopt).toBeNull();
  });
});

describe('SessionRegistry child view open set', () => {
  function attachment(registry: SessionRegistry) {
    return registry.getSubagentAttachment('root', ['worker']);
  }

  function snapshot(): PimoteEvent {
    return {
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child-session',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 6,
      state: {
        sessionId: 'child-session',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
    };
  }

  it('opens a view the server profile lists, without selecting it', async () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type === 'subagent_open_view') {
        registry.handleEvent(snapshot());
      }
      return { success: true, data: {} } as PimoteResponse;
    });

    registry.applyUserViews([{ sessionId: 'child-session', rootSessionId: 'root', path: ['worker'], workspacePath: '/workspace' }]);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(attachment(registry)?.closed).toBe(false);
    expect(registry.getSelectedSubagentPath('root')).toBeNull();
    send.mockRestore();
  });

  it('re-attaches on reconnect even when the attachment still looks open', async () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    let opens = 0;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type !== 'subagent_open_view') {
        return { success: true } as PimoteResponse;
      }
      opens += 1;
      registry.handleEvent(snapshot());
      return { success: true } as PimoteResponse;
    });
    registry.applyUserViews([{ sessionId: 'child-session', rootSessionId: 'root', path: ['worker'], workspacePath: '/workspace' }]);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(opens).toBe(1);

    // Socket death detached this client's observer, so a local attachment
    // proves nothing until the server answers a fresh open.
    registry.restoreUserViews();
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });
    expect(opens).toBe(2);
    send.mockRestore();
  });

  it('closes a view the server profile no longer lists', async () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    registry.handleEvent(snapshot());
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true } as PimoteResponse);

    registry.applyUserViews([]);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(attachment(registry)?.closed).toBe(true);
    send.mockRestore();
  });

  it('drops a stale local view when the server reports it unavailable', async () => {
    const registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
    registry.handleEvent(snapshot());
    const send = vi
      .spyOn(connection, 'send')
      .mockImplementation(async (command: any) =>
        command.type === 'subagent_open_view' ? ({ success: false, error: 'subagent_view_unavailable' } as PimoteResponse) : ({ success: true } as PimoteResponse),
      );

    await registry.openSubagentView('root', ['worker']);
    await new Promise((resolve) => {
      setTimeout(resolve, 0);
    });

    expect(attachment(registry)?.closed).toBe(true);
    send.mockRestore();
  });
});

describe('SessionRegistry subagent topology and child commands', () => {
  function node(path: ReadonlyArray<string>, overrides: Partial<SubagentNodeSnapshot> = {}): SubagentNodeSnapshot {
    return {
      path,
      incarnation: 'inc-1',
      sessionId: 'child-session',
      state: 'running',
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
      channels: [],
      waitingFor: [],
      hasSubgroup: false,
      held: false,
      ...overrides,
    };
  }

  function topology(sequence: number, ready: boolean, nodes: Array<SubagentNodeSnapshot>): PimoteEvent {
    return { type: 'subagent_snapshot', sessionId: 'root', sequence, ready, nodes };
  }

  function viewSnapshot(childSessionId = 'child-session', incarnation = 'inc-1'): Extract<PimoteEvent, { type: 'subagent_view_snapshot' }> {
    return {
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId,
      path: ['worker'],
      incarnation,
      viewCursor: 1,
      state: {
        sessionId: childSessionId,
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
    };
  }

  function sentCommands(send: ReturnType<typeof vi.spyOn>): Array<{ type: string } & Record<string, unknown>> {
    return send.mock.calls.map((call: Array<unknown>) => call[0] as { type: string } & Record<string, unknown>);
  }

  let registry: SessionRegistry;
  beforeEach(() => {
    registry = new SessionRegistry();
    registry.addSession('root', '/workspace', 'workspace');
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('keeps an open view whose child is absent until the provider is ready', () => {
    registry.handleEvent(viewSnapshot());

    registry.handleEvent(topology(1, false, []));
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);

    registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 1, sequence: 2, kind: 'ready' });
    expect(registry.getSubagentAttachment('root', ['worker'])).toMatchObject({ closed: true, closeReason: 'unavailable' });
  });

  it('keeps a view whose child a not-ready snapshot already lists', () => {
    registry.handleEvent(viewSnapshot());
    registry.handleEvent(topology(1, false, [node(['worker'])]));
    registry.handleEvent(topology(2, true, [node(['worker'])]));
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
  });

  it('ignores topology events the snapshot already includes and applies later ones', () => {
    registry.handleEvent(topology(5, true, [node(['worker'], { held: true, heldSettlement: 'idle' })]));

    registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 1, sequence: 5, kind: 'node_updated', node: node(['worker'], { held: false }) });
    expect(registry.getSubagentNode('root', ['worker'])).toMatchObject({ held: true, heldSettlement: 'idle' });

    registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 2, sequence: 6, kind: 'node_updated', node: node(['worker'], { held: false }) });
    expect(registry.getSubagentNode('root', ['worker'])?.held).toBe(false);
  });

  it('follows a runtime replacement to the new session id', () => {
    registry.handleEvent(topology(1, true, [node(['worker'])]));
    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 2,
      kind: 'runtime_replaced',
      path: ['worker'],
      incarnation: 'inc-1',
      oldSessionId: 'child-session',
      newSessionId: 'child-session-2',
    });
    expect(registry.getSubagentNode('root', ['worker'])?.sessionId).toBe('child-session-2');
  });

  it('sends the rendered child session with every child surface command', async () => {
    registry.handleEvent(viewSnapshot());
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true } as PimoteResponse);

    await registry.sendSurfaceCommand('child-session', { type: 'steer', message: 'Focus on tests.' });
    await registry.sendSurfaceCommand('child-session', { type: 'get_state' });
    await registry.sendSurfaceCommand('child-session', { type: 'navigate_tree', targetId: 'entry', summarize: true, customInstructions: 'Keep details' });

    const commands = sentCommands(send);
    expect(commands).toEqual([
      expect.objectContaining({ type: 'subagent_steer', message: 'Focus on tests.' }),
      expect.objectContaining({ type: 'subagent_get_state' }),
      expect.objectContaining({ type: 'subagent_navigate_tree', targetId: 'entry', summarize: true, customInstructions: 'Keep details' }),
    ]);
    for (const command of commands) {
      expect(command).toMatchObject({ sessionId: 'root', path: ['worker'], incarnation: 'inc-1', expectedSessionId: 'child-session' });
    }
  });

  it('rejects unsupported child surface commands', async () => {
    registry.handleEvent(viewSnapshot());
    const send = vi.spyOn(connection, 'send');

    await expect(registry.sendSurfaceCommand('child-session', { type: 'set_hold' } as any)).rejects.toThrow('Unsupported session-surface command');
    expect(sentCommands(send)).toEqual([]);
  });

  it('pairs a reconnect cursor with the child surface that issued it', async () => {
    registry.handleEvent({ ...viewSnapshot(), viewGeneration: 'generation-1' });
    registry.prepareSubagentViewsForReconnect();
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true } as PimoteResponse);

    await registry.openSubagentView('root', ['worker']);

    expect(sentCommands(send)).toContainEqual(expect.objectContaining({ type: 'subagent_open_view', viewCursor: 1, viewGeneration: 'generation-1' }));
  });

  it('does not advance a child cursor before replayed events arrive', async () => {
    registry.handleEvent({ ...viewSnapshot(), viewGeneration: 'generation-1' });
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child-session',
      path: ['worker'],
      incarnation: 'inc-1',
      viewGeneration: 'generation-1',
      viewCursor: 10,
      event: { type: 'session_restore', sessionId: 'child-session', mode: 'incremental_replay', status: 'started' },
    });
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true } as PimoteResponse);

    await registry.openSubagentView('root', ['worker']);
    registry.handleEvent({
      type: 'subagent_view_event',
      sessionId: 'root',
      childSessionId: 'child-session',
      path: ['worker'],
      incarnation: 'inc-1',
      viewGeneration: 'generation-1',
      viewCursor: 10,
      event: { type: 'buffered_events', sessionId: 'child-session', events: [{ type: 'agent_start', sessionId: 'child-session', cursor: 2 }] },
    });
    await registry.openSubagentView('root', ['worker']);

    expect(sentCommands(send)).toEqual([
      expect.objectContaining({ type: 'subagent_open_view', viewCursor: 1, viewGeneration: 'generation-1' }),
      expect.objectContaining({ type: 'subagent_open_view', viewCursor: 2, viewGeneration: 'generation-1' }),
    ]);
  });

  it('reopens a closed child from a new snapshot', async () => {
    registry.handleEvent({ ...viewSnapshot(), viewGeneration: 'old-generation', viewCursor: 20 });
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'subagent_open_view') {
        registry.handleEvent({ ...viewSnapshot(), viewGeneration: 'new-generation', viewCursor: 1 });
      }
      return { success: true } as PimoteResponse;
    });

    await registry.closeSubagentView('root', ['worker']);
    const reopened = await registry.openSubagentView('root', ['worker']);

    expect(reopened).toMatchObject({ closed: false, viewCursor: 1, viewGeneration: 'new-generation' });
    const open = sentCommands(send).find((command) => command.type === 'subagent_open_view');
    expect(open).not.toHaveProperty('viewCursor');
    expect(open).not.toHaveProperty('viewGeneration');
  });

  it('sends a hold change for one child incarnation', async () => {
    const send = vi.spyOn(connection, 'send').mockResolvedValue({ success: true } as PimoteResponse);

    await registry.setSubagentHold('root', ['worker'], 'inc-1', true);

    expect(sentCommands(send)).toEqual([expect.objectContaining({ type: 'subagent_set_hold', sessionId: 'root', path: ['worker'], incarnation: 'inc-1', held: true })]);
  });

  it('keeps the view and opens it again when the host asks for a retry', async () => {
    vi.useFakeTimers();
    registry.handleEvent(viewSnapshot());
    let opens = 0;
    const send = vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type !== 'subagent_open_view') {
        return { success: true } as PimoteResponse;
      }
      opens += 1;
      return opens === 1 ? ({ success: false, error: 'subagent_view_retry' } as PimoteResponse) : ({ success: true } as PimoteResponse);
    });

    expect(await registry.openSubagentView('root', ['worker'])).toBeNull();
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
    expect(sentCommands(send).some((command) => command.type === 'subagent_close_view')).toBe(false);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(opens).toBe(2);
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
  });

  it('stops retrying after a bounded number of attempts', async () => {
    vi.useFakeTimers();
    let opens = 0;
    vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type === 'subagent_open_view') {
        opens += 1;
      }
      return { success: false, error: 'subagent_view_retry' } as PimoteResponse;
    });

    await registry.openSubagentView('root', ['worker']);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const settled = opens;
    await vi.advanceTimersByTimeAsync(10 * 60_000);

    expect(settled).toBeGreaterThan(1);
    expect(opens).toBe(settled);
  });

  it('stops retrying once the user closes the view', async () => {
    vi.useFakeTimers();
    registry.handleEvent(viewSnapshot());
    let opens = 0;
    vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type === 'subagent_open_view') {
        opens += 1;
        return { success: false, error: 'subagent_view_retry' } as PimoteResponse;
      }
      return { success: true } as PimoteResponse;
    });

    await registry.openSubagentView('root', ['worker']);
    await registry.closeSubagentView('root', ['worker']);
    await vi.advanceTimersByTimeAsync(60_000);

    expect(opens).toBe(1);
  });

  it('stays closed when a retry answer arrives for an open the user already closed', async () => {
    vi.useFakeTimers();
    registry.handleEvent(viewSnapshot());
    let answerFirstOpen!: (reply: PimoteResponse) => void;
    let opens = 0;
    vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type === 'subagent_open_view' && ++opens === 1) {
        return new Promise<PimoteResponse>((resolve) => {
          answerFirstOpen = resolve;
        });
      }
      if (command.type === 'subagent_open_view') {
        registry.handleEvent(viewSnapshot());
      }
      return { success: true } as PimoteResponse;
    });

    const opening = registry.openSubagentView('root', ['worker']);
    expect(await registry.closeSubagentView('root', ['worker'])).toBe(true);
    answerFirstOpen({ success: false, error: 'subagent_view_retry' } as PimoteResponse);
    await opening;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(opens).toBe(1);
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(true);
  });

  it('cancels a first open and ignores its snapshot while the close is pending', async () => {
    let answerOpen!: (reply: PimoteResponse) => void;
    let answerClose!: (reply: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type === 'subagent_open_view') {
        return new Promise<PimoteResponse>((resolve) => {
          answerOpen = resolve;
        });
      }
      return new Promise<PimoteResponse>((resolve) => {
        answerClose = resolve;
      });
    });

    const opening = registry.openSubagentView('root', ['worker']);
    const closing = registry.closeSubagentView('root', ['worker']);
    registry.handleEvent(viewSnapshot());
    answerOpen({ success: true } as PimoteResponse);
    answerClose({ success: true } as PimoteResponse);

    await expect(opening).resolves.toBeNull();
    await expect(closing).resolves.toBe(true);
    expect(registry.getSubagentAttachment('root', ['worker'])).toBeNull();
    expect(registry.getSelectedSubagentPath('root')).toBeNull();
  });

  it('reattaches a view opened by this connection when the provider returns', async () => {
    const path = ['worker'];
    let runtime = { sessionId: 'child-session', incarnation: 'inc-1' };
    registry.handleEvent(topology(1, true, [node(path, runtime)]));
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      if (command.type === 'subagent_open_view') {
        registry.handleEvent(viewSnapshot(runtime.sessionId, runtime.incarnation));
        registry.applyUserViews([{ sessionId: runtime.sessionId, rootSessionId: 'root', path, workspacePath: '/workspace' }]);
      }
      return { id: command.id ?? 'fixture', success: true };
    });

    await expect(registry.openSubagentView('root', path)).resolves.toMatchObject({ sessionId: runtime.sessionId, closed: false });
    registry.handleEvent(topology(0, false, []));
    runtime = { sessionId: 'replacement-session', incarnation: 'inc-2' };
    registry.handleEvent(topology(1, true, [node(path, runtime)]));

    await vi.waitFor(() => expect(registry.getSubagentAttachment('root', path)).toMatchObject({ ...runtime, closed: false }));
  });

  it('opens a wanted view again when the provider becomes ready after its retries ran out', async () => {
    vi.useFakeTimers();
    registry.handleEvent(topology(1, false, []));
    registry.applyUserViews([{ sessionId: 'child-session', rootSessionId: 'root', path: ['worker'], workspacePath: '/workspace' }]);
    let ready = false;
    let opens = 0;
    vi.spyOn(connection, 'send').mockImplementation(async (command: any) => {
      if (command.type !== 'subagent_open_view') {
        return { success: true } as PimoteResponse;
      }
      opens += 1;
      if (!ready) {
        return { success: false, error: 'subagent_view_retry' } as PimoteResponse;
      }
      registry.handleEvent(viewSnapshot());
      return { success: true } as PimoteResponse;
    });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const exhausted = opens;

    ready = true;
    registry.handleEvent({ type: 'subagent_event', sessionId: 'root', cursor: 2, sequence: 2, kind: 'ready' });
    await vi.advanceTimersByTimeAsync(0);

    expect(opens).toBe(exhausted + 1);
    expect(registry.getSubagentAttachment('root', ['worker'])?.closed).toBe(false);
  });

  it('releases retained transcript and toolExecutions on permanent teardown while keeping attachment metadata', () => {
    const snapshot = viewSnapshot();
    snapshot.messages = [{ role: 'user', content: [{ type: 'text', text: 'do work' }] }];
    snapshot.state.messageCount = 1;
    registry.handleEvent(snapshot);
    const attachment = registry.getSubagentAttachment('root', ['worker'])!;
    attachment.toolExecutions = { tc1: { name: 'bash', args: {}, partialResult: 'out', status: 'completed' } };
    expect(attachment.messages).toHaveLength(1);

    registry.handleEvent({
      type: 'subagent_event',
      sessionId: 'root',
      cursor: 1,
      sequence: 2,
      kind: 'node_removed',
      reason: 'removed',
      node: node(['worker']),
    });

    const closed = registry.getSubagentAttachment('root', ['worker'])!;
    expect(closed.closed).toBe(true);
    expect(closed.closeReason).toBe('teardown');
    expect(closed.sessionId).toBe('child-session');
    expect(closed.messages).toEqual([]);
    expect(closed.toolExecutions).toEqual({});
  });

  it('mutates bash execution output in-place and throttles streaming delta activity timestamps', () => {
    registry.startBash('root', { id: 'b1', command: 'echo hi', excludeFromContext: false });
    const bashMapBefore = registry.sessions.root.bashExecutions;
    registry.updateBash('root', { id: 'b1', delta: 'chunk1' });
    registry.updateBash('root', { id: 'b1', delta: 'chunk2' });
    expect(registry.sessions.root.bashExecutions).toBe(bashMapBefore);
    expect(registry.sessions.root.bashExecutions.b1.output).toBe('chunk1chunk2');

    registry.handleEvent({ type: 'message_start', sessionId: 'root', cursor: 1, role: 'assistant', timestamp: '2026-01-01T00:00:00.000Z' });
    expect(registry.sessions.root.lastBotActivityTimestamp).toBe('2026-01-01T00:00:00.000Z');

    registry.handleEvent({
      type: 'message_update',
      sessionId: 'root',
      cursor: 2,
      subtype: 'start',
      contentIndex: 0,
      content: { type: 'text', text: '' },
      timestamp: '2026-01-01T00:00:01.000Z',
    });
    expect(registry.sessions.root.lastBotActivityTimestamp).toBe('2026-01-01T00:00:00.000Z');

    registry.handleEvent({
      type: 'message_update',
      sessionId: 'root',
      cursor: 3,
      subtype: 'delta',
      contentIndex: 0,
      content: { type: 'text', text: 'hello' },
      timestamp: '2026-01-01T00:00:06.000Z',
    });
    expect(registry.sessions.root.lastBotActivityTimestamp).toBe('2026-01-01T00:00:06.000Z');

    registry.handleEvent({
      type: 'message_end',
      sessionId: 'root',
      cursor: 4,
      message: { role: 'assistant', content: [{ type: 'text', text: 'hello' }] },
      timestamp: '2026-01-01T00:00:06.500Z',
    });
    expect(registry.sessions.root.lastBotActivityTimestamp).toBe('2026-01-01T00:00:06.500Z');
  });
});
