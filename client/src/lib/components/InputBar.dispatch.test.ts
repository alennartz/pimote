// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { PimoteCommand, PimoteResponse } from '@pimote/shared';
import InputBar from './InputBar.svelte';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { branchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
import { dismissShare, queueSharedImages } from '#lib/stores/share-target.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';

// The composer settles its optimistic transcript entry and pending-steer pill
// from the dispatch outcome the server reports (started | queued | handled).

const mounted: Array<ReturnType<typeof mount>> = [];
const uploadedImageRef = `/i/${'a'.repeat(64)}`;

beforeEach(() => {
  Element.prototype.scrollIntoView ??= () => {};
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).startsWith('data:')) {
        return { ok: true, blob: async () => new Blob([]) };
      }
      if (String(input) === '/api/images') {
        return { ok: true, json: async () => ({ url: uploadedImageRef }) };
      }
      throw new Error(`Unexpected fetch: ${String(input)}`);
    }),
  );
});

function setupSession(streaming: boolean) {
  sessionRegistry.addSession('s1', '/workspace/s1', 's1');
  sessionRegistry.switchTo('s1');
  const session = sessionRegistry.sessions['s1'];
  session.isStreaming = streaming;
  session.status = streaming ? 'working' : 'idle';
  connection.ready = true;
  return session;
}

async function submit(text: string, images: Array<string> = []) {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(InputBar, { target }));
  await tick();
  const conversation = sessionRegistry.viewedConversation;
  if (images.length > 0 && conversation) {
    conversation.chatDraftImages = images;
    await tick();
  }
  const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  const button = target.querySelector<HTMLButtonElement>('button[title="Steer"], button[title="Send"]')!;
  button.click();
  for (let i = 0; i < 10; i++) {
    await tick();
  }
  return textarea;
}

async function typeInto(textarea: HTMLTextAreaElement, text: string) {
  textarea.value = text;
  textarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

function respond(data: unknown, success = true) {
  const sent: Array<PimoteCommand> = [];
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    sent.push(command);
    return { id: 'r', success, ...(success ? { data } : { error: 'rejected' }) };
  });
  return sent;
}

function texts() {
  return sessionRegistry.sessions['s1'].messages.map((m) => m.content.find((c) => c.type === 'text')?.text);
}

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  dismissShare();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  sessionRegistry.clearSubagentRoot('s1');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  connection.ready = false;
  branchTreeStore.close();
  await drainBodyScrollLockCleanup();
});

describe('session capability dispatch', () => {
  it.each(['/new', '/compact', '!literal text'])('sends %s with images when command features are absent', async (text) => {
    setupSession(false);
    sessionRegistry.handleEvent({
      type: 'full_resync',
      sessionId: 's1',
      messages: [],
      state: {
        sessionId: 's1',
        harnessId: 'registered-tool',
        harnessLabel: 'Registered Tool',
        features: ['imageInput', 'cancel'],
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
    });
    const sent = respond({ outcome: 'started' });

    await submit(text, ['data:image/webp;base64,AQIDBA==']);

    expect(sent).toContainEqual({ type: 'prompt', sessionId: 's1', message: text, images: [uploadedImageRef], clientMessageId: expect.any(String) });
    expect(texts()).toContain(text);
    expect(document.querySelector('[title="Slash commands"]')).toBeNull();
  });

  it.each(['/new', '/reload', '/login', '/logout', '/compact some notes', '/tree'])('sends %s as an ordinary prompt with prompt commands enabled', async (text) => {
    const session = setupSession(false);
    session.features = ['pimoteNewSession', 'promptCommands'];
    session.promptCommands = [{ name: text.slice(1).split(' ')[0], description: 'Harness command' }];
    const sent = respond({ outcome: 'started' });

    await submit(text);

    expect(sent).toContainEqual({ type: 'prompt', sessionId: 's1', message: text, clientMessageId: expect.any(String) });
    expect(texts()).toContain(text);
    expect(branchTreeStore.state.open).toBe(false);
  });

  it('keeps a draft during a turn and offers cancellation without steering', async () => {
    const session = setupSession(true);
    session.harnessId = 'registered-tool';
    session.features = ['imageInput', 'cancel'];
    const sent = respond({});

    const textarea = await submit('Keep my draft');

    expect(textarea.value).toBe('Keep my draft');
    expect(document.querySelector('[title="Steer"]')).toBeNull();
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'prompt' }));
    document.querySelector<HTMLButtonElement>('button[title="Abort"]')!.click();
    await vi.waitFor(() => expect(sent).toContainEqual({ type: 'abort', sessionId: 's1' }));
  });

  it('submits text during a turn without adding a queue entry or exposing cancellation', async () => {
    const session = setupSession(true);
    session.harnessId = 'registered-tool';
    session.features = ['promptWhileRunning'];
    const sent = respond({ outcome: 'started' });

    const images = ['data:image/webp;base64,AQIDBA=='];
    queueSharedImages(images);
    sessionRegistry.stageWorkspaceShare('s1');
    const textarea = await submit('Check progress');
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    textarea.dispatchEvent(escape);

    expect(sent).toContainEqual({ type: 'prompt', sessionId: 's1', message: 'Check progress' });
    expect(session.chatDraftImages).toBeUndefined();
    session.features = ['promptWhileRunning', 'imageInput'];
    sessionRegistry.stageWorkspaceShare('s1');
    expect(session.chatDraftImages).toEqual(images);
    expect(session.pendingSteeringMessages).toEqual([]);
    expect(document.querySelector('[title="Abort"]')).toBeNull();
    expect(escape.defaultPrevented).toBe(false);
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'abort' }));
  });
});

describe('child steering dispatch', () => {
  function selectChild(streaming: boolean) {
    setupSession(false);
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 's1',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 1,
      state: {
        sessionId: 'child',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: streaming,
        isCompacting: false,
        autoCompactionEnabled: false,
        messageCount: 0,
      },
      messages: [],
    });
    sessionRegistry.selectSubagentView('s1', ['worker']);
    return sessionRegistry.getSubagentAttachment('s1', ['worker'])!;
  }

  it('shows the pending child message while a steer request is in flight', async () => {
    const child = selectChild(true);
    let release!: (response: PimoteResponse) => void;
    const send = vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    await submit('Check progress');
    expect(send.mock.calls[0][0]).toMatchObject({ type: 'subagent_submit_chat_message', message: 'Check progress', delivery: 'steer' });
    expect(child.pendingSteeringMessages).toEqual(['Check progress']);
    release({ id: 'r', success: false, error: 'rejected' });
    for (let i = 0; i < 4; i++) {
      await tick();
    }
    expect(child.pendingSteeringMessages).toEqual([]);
  });

  it('removes the optimistic transcript row when a stale idle view queues its prompt', async () => {
    const child = selectChild(false);
    const sent = respond({ outcome: 'queued' });
    await submit('Check progress');
    expect(sent[0]).toMatchObject({ type: 'subagent_submit_chat_message', message: 'Check progress', delivery: 'steer' });
    expect(child.messages).toEqual([]);
  });

  it('shows a staged image in the optimistic child transcript', async () => {
    const child = selectChild(false);
    const sent = respond({ outcome: 'started' });
    const imageUrl = 'data:image/webp;base64,AQIDBA==';

    await submit('Inspect this', [imageUrl]);

    expect(sent[0]).toMatchObject({ type: 'subagent_submit_chat_message', message: 'Inspect this', delivery: 'steer', images: [uploadedImageRef] });
    expect(child.messages[0].content).toEqual([
      { type: 'text', text: 'Inspect this' },
      { type: 'image', image: { data: 'AQIDBA==', mimeType: 'image/webp' } },
    ]);
  });
});

describe('prompt dispatch outcome', () => {
  it('clears the composer when the optimistic entry is added, before the dispatch response', async () => {
    setupSession(false);
    let release!: (response: PimoteResponse) => void;
    const sent = vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('hello');

    expect(textarea.value).toBe('');
    expect(texts()).toEqual(['hello']);
    expect(sent).toHaveBeenCalledTimes(1);

    release({ id: 'r', success: true, data: { outcome: 'started' } });
    await tick();
  });

  it('does not clear a newer draft when the dispatch response arrives', async () => {
    setupSession(false);
    let release!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('hello');

    textarea.value = 'next draft';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    release({ id: 'r', success: true, data: { outcome: 'started' } });
    for (let i = 0; i < 4; i++) {
      await tick();
    }

    expect(textarea.value).toBe('next draft');
  });

  it('a started prompt keeps its optimistic entry and sends its clientMessageId', async () => {
    setupSession(false);
    const sent = respond({ outcome: 'started' });
    await submit('hello');
    const command = sent[0] as Extract<PimoteCommand, { type: 'submit_chat_message' }>;
    expect(command.clientMessageId).toEqual(expect.any(String));
    expect(texts()).toEqual(['hello']);
    expect(sessionRegistry.sessions['s1'].optimisticEntries).toEqual([expect.objectContaining({ clientMessageId: command.clientMessageId })]);
  });

  it('shows a staged image in the optimistic transcript and sends it with the prompt', async () => {
    const session = setupSession(false);
    const sent = respond({ outcome: 'started' });
    const imageUrl = 'data:image/png;base64,AQIDBA==';

    await submit('Look at this', [imageUrl]);

    expect(sent[0]).toMatchObject({ type: 'submit_chat_message', message: 'Look at this', images: [uploadedImageRef] });
    expect(session.messages[0].content).toEqual([
      { type: 'text', text: 'Look at this' },
      { type: 'image', image: { data: 'AQIDBA==', mimeType: 'image/png' } },
    ]);
  });

  it.each(['queued', 'handled'])('a %s prompt drops its optimistic entry', async (outcome) => {
    setupSession(false);
    respond({ outcome });
    const textarea = await submit('hello');
    expect(texts()).toEqual([]);
    expect(sessionRegistry.sessions['s1'].optimisticEntries).toEqual([]);
    expect(textarea.value).toBe('');
  });

  it('a rejected prompt drops its optimistic entry and keeps the text in the composer', async () => {
    setupSession(false);
    respond(undefined, false);
    const textarea = await submit('hello');
    expect(texts()).toEqual([]);
    expect(textarea.value).toBe('hello');
  });

  it('slash input gets no optimistic entry and no clientMessageId', async () => {
    setupSession(false);
    const sent = respond(undefined);
    await submit('/quota');
    expect(sent[0]).not.toHaveProperty('clientMessageId');
    expect(texts()).toEqual([]);
  });

  it('slash input uses the prompt path while streaming', async () => {
    setupSession(true);
    const sent = respond(undefined);
    await submit('/tree');
    expect(sent[0]).toMatchObject({ type: 'submit_chat_message', sessionId: 's1', message: '/tree' });
  });

  it('opens the tree dialog when a streaming slash command returns tree data', async () => {
    setupSession(true);
    respond({ tree: [], currentLeafId: null });
    await submit('/tree');
    expect(branchTreeStore.state).toMatchObject({ open: true, sessionId: 's1', tree: [], currentLeafId: null });
  });
});

describe('compact dispatch outcome', () => {
  it('clears the composer immediately on submit and captures the originating session and instructions', async () => {
    const session = setupSession(false);
    let release!: (response: PimoteResponse) => void;
    const send = vi.spyOn(connection, 'send').mockImplementation((command) => {
      expect(command).toEqual({
        type: 'compact',
        sessionId: 's1',
        customInstructions: 'focus on file diffs',
      });
      return new Promise<PimoteResponse>((resolve) => {
        release = resolve;
      });
    });
    const textarea = await submit('  /compact focus on file diffs  ');

    expect(textarea.value).toBe('');
    expect(session.draftText).toBe('');
    expect(send).toHaveBeenCalledTimes(1);
    release({ id: 'r', success: true });
    for (let i = 0; i < 4; i++) {
      await tick();
    }

    expect(textarea.value).toBe('');
    expect(session.draftText).toBe('');
  });

  it('keeps a newer draft typed during the compact instead of restoring the submitted one', async () => {
    const session = setupSession(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    let release!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('/compact old instructions');
    expect(textarea.value).toBe('');
    await typeInto(textarea, '/compact newer instructions');

    release({ id: 'r', success: false, error: 'rejected' });
    for (let i = 0; i < 4; i++) {
      await tick();
    }

    expect(textarea.value).toBe('/compact newer instructions');
    expect(session.draftText).toBe('/compact newer instructions');
  });

  it('clears the originating draft without touching another viewed session', async () => {
    const session = setupSession(false);
    sessionRegistry.addSession('s2', '/workspace/s2', 's2');
    const other = sessionRegistry.sessions['s2'];
    other.draftText = 's2 draft';
    let release!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('/compact old instructions');

    expect(session.draftText).toBe('');
    sessionRegistry.switchTo('s2');
    await tick();
    expect(textarea.value).toBe('s2 draft');
    release({ id: 'r', success: true });
    for (let i = 0; i < 4; i++) {
      await tick();
    }

    expect(session.draftText).toBe('');
    expect(other.draftText).toBe('s2 draft');
    expect(textarea.value).toBe('s2 draft');

    sessionRegistry.switchTo('s1');
    await tick();
    expect(textarea.value).toBe('');
  });

  async function disconnectDuringCompact() {
    const session = setupSession(false);
    session.messages = [{ role: 'compactionSummary', entryId: 'previous', content: [] }];
    vi.spyOn(connection, 'send').mockImplementation(async () => {
      connection.ready = false;
      throw new Error('WebSocket closed');
    });
    const textarea = await submit('/compact keep decisions');
    expect(textarea.value).toBe('');
    expect(document.querySelector('[role="alert"]')).toBeNull();
    return textarea;
  }

  function restoreCompact(entryId: string, isCompacting = false) {
    sessionRegistry.handleEvent({
      type: 'full_resync',
      sessionId: 's1',
      state: {
        sessionId: 's1',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting,
        autoCompactionEnabled: false,
        messageCount: 1,
      },
      messages: [{ role: 'compactionSummary', entryId, content: [] }],
    });
    connection.ready = true;
  }

  it('keeps the composer clear when compaction finished while disconnected', async () => {
    const textarea = await disconnectDuringCompact();
    restoreCompact('new');
    await tick();
    expect(textarea.value).toBe('');
    expect(sessionRegistry.sessions.s1.draftText).toBe('');
  });

  it('recovers instructions if the restored session still has only the previous summary', async () => {
    const textarea = await disconnectDuringCompact();
    restoreCompact('previous');
    await tick();
    expect(textarea.value).toBe('/compact keep decisions');
  });

  it('recovers the command if compaction is aborted after reconnect', async () => {
    const textarea = await disconnectDuringCompact();
    restoreCompact('previous', true);
    await tick();
    expect(textarea.value).toBe('');
    sessionRegistry.handleEvent({
      type: 'auto_compaction_end',
      sessionId: 's1',
      cursor: 1,
      timestamp: new Date().toISOString(),
      aborted: true,
      willRetry: false,
      result: undefined,
    });
    await tick();
    expect(textarea.value).toBe('/compact keep decisions');
  });

  it('waits for an in-progress compaction after reconnect without replacing newer text', async () => {
    const textarea = await disconnectDuringCompact();
    restoreCompact('previous', true);
    await tick();
    expect(textarea.value).toBe('');
    await typeInto(textarea, 'next message');
    restoreCompact('previous');
    await tick();
    expect(textarea.value).toBe('next message');
  });

  it('restores the draft when the compact response is rejected', async () => {
    const session = setupSession(false);
    vi.spyOn(connection, 'send').mockResolvedValue({ id: 'r', success: false, error: 'rejected' });
    const textarea = await submit('/compact old instructions');

    expect(textarea.value).toBe('/compact old instructions');
    expect(session.draftText).toBe('/compact old instructions');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('rejected');
  });

  it('restores the draft when compact dispatch throws', async () => {
    const session = setupSession(false);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(connection, 'send').mockRejectedValue(new Error('offline'));
    const textarea = await submit('/compact old instructions');

    expect(textarea.value).toBe('/compact old instructions');
    expect(session.draftText).toBe('/compact old instructions');
  });

  it('restores the originating draft in the registry when a compact response fails after switching sessions', async () => {
    const session = setupSession(false);
    sessionRegistry.addSession('s2', '/workspace/s2', 's2');
    const other = sessionRegistry.sessions['s2'];
    other.draftText = 's2 draft';
    let release!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('/compact old instructions');

    sessionRegistry.switchTo('s2');
    await tick();
    release({ id: 'r', success: false, error: 'rejected' });
    for (let i = 0; i < 4; i++) {
      await tick();
    }

    expect(session.draftText).toBe('/compact old instructions');
    expect(other.draftText).toBe('s2 draft');
    expect(textarea.value).toBe('s2 draft');
  });
});

describe('steer dispatch outcome', () => {
  it('clears the composer when the pending steer is shown, before the dispatch response', async () => {
    const session = setupSession(true);
    let release!: (response: PimoteResponse) => void;
    vi.spyOn(connection, 'send').mockImplementation(
      () =>
        new Promise<PimoteResponse>((resolve) => {
          release = resolve;
        }),
    );
    const textarea = await submit('turn left');

    expect(textarea.value).toBe('');
    expect(session.pendingSteeringMessages).toEqual(['turn left']);

    release({ id: 'r', success: true, data: { outcome: 'queued' } });
    await tick();
  });

  it('a queued steer keeps its pending pill', async () => {
    const session = setupSession(true);
    respond({ outcome: 'queued' });
    await submit('turn left');
    expect(session.pendingSteeringMessages).toEqual(['turn left']);
  });

  it('a handled steer drops its pending pill', async () => {
    const session = setupSession(true);
    respond({ outcome: 'handled' });
    const textarea = await submit('turn left');
    expect(session.pendingSteeringMessages).toEqual([]);
    expect(textarea.value).toBe('');
  });

  it('a rejected steer drops its pill and keeps the text in the composer', async () => {
    const session = setupSession(true);
    respond(undefined, false);
    const textarea = await submit('turn left');
    expect(session.pendingSteeringMessages).toEqual([]);
    expect(textarea.value).toBe('turn left');
  });

  it('sends staged images with a text steer and clears them after dispatch', async () => {
    const session = setupSession(true);
    const image = 'data:image/png;base64,AAA';
    const sent = respond({ outcome: 'queued' });
    const textarea = await submit('turn left', [image]);
    expect(sent[0]).toMatchObject({ type: 'submit_chat_message', delivery: 'steer', sessionId: 's1', message: 'turn left', images: [uploadedImageRef] });
    expect(textarea.value).toBe('');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(0);
    expect(session.pendingSteeringMessages).toEqual(['turn left']);
  });

  it('keeps image-only steering disabled', async () => {
    setupSession(true);
    const image = 'data:image/png;base64,AAA';
    const send = vi.spyOn(connection, 'send');
    const textarea = await submit('', [image]);
    const button = document.querySelector<HTMLButtonElement>('button[title="Steer"]')!;
    expect(button.disabled).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(1);
  });

  it('restores staged images when a steer is rejected', async () => {
    setupSession(true);
    const image = 'data:image/png;base64,AAA';
    respond(undefined, false);
    const textarea = await submit('turn left', [image]);
    expect(textarea.value).toBe('turn left');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(1);
  });

  it('restores staged images when steer dispatch loses the connection', async () => {
    setupSession(true);
    const image = 'data:image/png;base64,AAA';
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(connection, 'send').mockRejectedValue(new Error('offline'));
    const textarea = await submit('turn left', [image]);
    expect(textarea.value).toBe('turn left');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(1);
  });

  it('keeps staged images when a streaming slash command is handled', async () => {
    setupSession(true);
    const image = 'data:image/png;base64,AAA';
    const sent = respond(undefined);
    const textarea = await submit('/tree', [image]);
    expect(sent[0]).toMatchObject({ type: 'submit_chat_message', sessionId: 's1', message: '/tree' });
    expect(sent[0]).not.toHaveProperty('images');
    expect(textarea.value).toBe('');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(1);
  });

  it('restores slash text without duplicating retained images after failure', async () => {
    setupSession(true);
    const image = 'data:image/png;base64,AAA';
    respond(undefined, false);
    const textarea = await submit('/tree', [image]);
    expect(textarea.value).toBe('/tree');
    expect(document.querySelectorAll('img[alt="Staged"]')).toHaveLength(1);
  });
});

describe('multi-harness compact, handoff, and slash command icons', () => {
  it('intercepts /compact on external harnesses advertising manualCompaction', async () => {
    const session = setupSession(false);
    session.harnessId = 'claude';
    session.harnessLabel = 'Claude';
    session.features = ['cancel', 'manualCompaction', 'promptCommands'];
    session.promptCommands = [
      { name: 'compact', description: 'Claude compact' },
      { name: 'review', description: 'Review PR' },
    ];
    const sent = respond({});

    await submit('/compact focus on tests');

    expect(sent).toContainEqual({ type: 'compact', sessionId: 's1', customInstructions: 'focus on tests' });
    expect(sent).not.toContainEqual(expect.objectContaining({ type: 'prompt' }));
  });

  it('annotates only external prompt commands with a harness icon and excludes intercepted commands', async () => {
    const session = setupSession(false);
    session.harnessId = 'claude';
    session.harnessLabel = 'Claude';
    session.features = ['manualCompaction', 'handoff', 'pimoteNewSession', 'promptCommands'];
    session.promptCommands = [
      { name: 'compact', description: 'External compact' },
      { name: 'handoff', description: 'External handoff' },
      { name: 'review', description: 'Review code changes' },
    ];
    serverCapabilities.handleEvent({
      type: 'server_capabilities',
      voice: false,
      tagSnippets: [],
      harnesses: [{ id: 'claude', label: 'Claude', icon: 'claude' }],
    });

    const target = document.createElement('div');
    document.body.append(target);
    mounted.push(mount(InputBar, { target }));
    await tick();

    const textarea = target.querySelector<HTMLTextAreaElement>('textarea[aria-label="Message"]')!;
    await typeInto(textarea, '/');

    const buttons = [...target.querySelectorAll<HTMLButtonElement>('button')].filter((b) => b.querySelector('span.font-medium'));
    const byName = new Map(buttons.map((b) => [(b.querySelector('span.font-medium')?.textContent ?? '').trim(), b]));

    expect(byName.has('review')).toBe(true);
    expect(byName.has('compact')).toBe(true);
    expect(byName.has('handoff')).toBe(true);
    expect(byName.has('new')).toBe(true);

    // External command gets the harness icon with accessible label and no text badge.
    const reviewBtn = byName.get('review')!;
    const iconWrapper = reviewBtn.querySelector('[aria-label="Claude command"]');
    expect(iconWrapper).not.toBeNull();
    expect(iconWrapper?.querySelector('svg')).not.toBeNull();
    expect(iconWrapper?.textContent?.trim()).toBe('');

    // Native Pimote commands have ZERO harness icon annotation.
    for (const nativeName of ['compact', 'handoff', 'new']) {
      expect(byName.get(nativeName)?.querySelector('svg')).toBeNull();
    }
  });

  it('opens HandoffDialog on /handoff, hands off to a new conversation, and seeds draftText', async () => {
    const session = setupSession(false);
    session.harnessId = 'pi';
    session.harnessLabel = 'Pi';
    session.features = ['commands', 'handoff', 'autoCompaction'];
    session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
    serverCapabilities.handleEvent({
      type: 'server_capabilities',
      voice: false,
      tagSnippets: [],
      harnesses: [
        { id: 'pi', label: 'Pi', icon: 'pi', default: true, models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] },
        { id: 'claude', label: 'Claude', icon: 'claude', models: [{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] },
      ],
    });
    const sent: Array<PimoteCommand> = [];
    vi.spyOn(connection, 'send').mockImplementation(async (command) => {
      sent.push(command);
      if (command.type === 'handoff') {
        return {
          id: 'h1',
          success: true,
          data: {
            sessionId: 's2',
            workspacePath: '/workspace/s1',
            harnessId: 'pi',
            draftText: 'Generated handoff brief for the new session',
          },
        };
      }
      if (command.type === 'open_session') {
        return {
          id: 'o1',
          success: true,
          data: {
            sessionId: 's2',
            workspacePath: '/workspace/s1',
            meta: {
              gitBranch: 'main',
              contextUsage: null,
              handedOffFrom: { sessionId: 's1', title: 'Source session' },
            },
          },
        };
      }
      return { id: 'ack', success: true, data: {} };
    });

    const textarea = await submit('/handoff implement the REST endpoint');
    expect(textarea.value).toBe('');

    await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
    const dialog = document.body.querySelector('[role="dialog"]')!;
    expect(dialog.querySelector('textarea')?.value).toBe('implement the REST endpoint');

    const createBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Create handoff')!;
    createBtn.click();

    await vi.waitFor(() =>
      expect(sent).toContainEqual(
        expect.objectContaining({
          type: 'handoff',
          sessionId: 's1',
          prompt: 'implement the REST endpoint',
          harnessId: 'pi',
          provider: 'anthropic',
          modelId: 'claude-sonnet-4',
          workspacePath: '/workspace/s1',
          openInComposer: true,
        }),
      ),
    );
    await vi.waitFor(() => expect(sessionRegistry.viewedSessionId).toBe('s2'));
    expect(sessionRegistry.sessions['s2'].draftText).toBe('Generated handoff brief for the new session');
    expect(sessionRegistry.sessions['s2'].handedOffFrom).toEqual({ sessionId: 's1', title: 'Source session' });
    await vi.waitFor(() => expect(textarea.value).toBe('Generated handoff brief for the new session'));
  });
});
