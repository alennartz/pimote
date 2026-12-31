import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { contentText, fauxAssistantMessage, fauxProvider, fauxToolCall, getCurrentSystemMessage, getSystemMessageText } from '@earendil-works/pi-ai';
import type { UserMessage } from '@earendil-works/pi-ai';
import { createAgentSession, createSyntheticSourceInfo, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionFactory, NextTurnUserMessage, PromptTemplate } from '@earendil-works/pi-coding-agent';
import { encodeReply, withAttachments } from '../../shared/dist/index.js';
import type { ConversationMember, PimoteAgentMessage } from '../../shared/dist/index.js';
import { createManagerDiscoveryExtension } from './manager/attachment.js';
import { quoteContext } from './quote-context.js';
import { createConversationSurface } from './conversation-surface.js';
import type { ConversationSurface, ConversationSurfaceOptions } from './conversation-surface.js';

const directories = new Set<string>();
const sessions = new Set<AgentSession>();
const surfaces = new Set<ConversationSurface>();

afterEach(async () => {
  for (const surface of surfaces) {
    surface.close();
  }
  surfaces.clear();
  for (const session of sessions) {
    session.dispose();
  }
  sessions.clear();
  for (const directory of directories) {
    await rm(directory, { recursive: true, force: true });
  }
  directories.clear();
});

async function openPi(sessionManager?: SessionManager, extension?: ExtensionFactory, templates: Array<PromptTemplate> = []) {
  const cwd = sessionManager?.getCwd() ?? (await mkdtemp(join(tmpdir(), 'pimote-pi-submissions-')));
  directories.add(cwd);
  const faux = fauxProvider({ models: [{ id: 'test', input: ['text', 'image'] }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    promptsOverride: () => ({ prompts: templates, diagnostics: [] }),
    noThemes: true,
    agentsFilesOverride: () => ({ agentsFiles: [] }),
    extensionFactories: extension ? [extension] : [],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    model: faux.getModel(),
    modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager: sessionManager ?? SessionManager.create(cwd, cwd),
    noTools: 'builtin',
  });
  sessions.add(session);
  await session.bindExtensions({});
  return { session, faux };
}

async function openChatSurface(
  session: AgentSession,
  users: ReadonlyArray<string>,
  options: Pick<ConversationSurfaceOptions, 'rotationDispatch' | 'rotationPending' | 'onBeforePrompt' | 'onCodingReply'> = {},
): Promise<ConversationSurface> {
  const surface = createConversationSurface({ conversationId: session.sessionId, session, kind: 'root', connectedUsers: () => users, ...options });
  surfaces.add(surface);
  await surface.ensureInitialized();
  return surface;
}

it('keeps directed exchanges inline across reopen, gives Pi attributed context and routes only its finished reply', async () => {
  const alice: ConversationMember = { kind: 'human', id: 'Alice', name: 'Alice', handle: 'alice' };
  const guest: ConversationMember = { kind: 'agent', id: 'agent-design', name: 'Design', handle: 'design' };
  const { session } = await openPi();
  const initial = await openChatSurface(session, ['Alice']);
  const live: Array<PimoteAgentMessage> = [];
  initial.subscribe((event) => {
    if (event.type === 'message_end') {
      live.push(event.message);
    }
  });
  const question = '@design Which color?';
  await initial.dispatch({ type: 'submit_chat_message', delivery: 'nextTurn', message: question }, { username: 'Alice', chatAuthor: alice, chatRequestId: 'question' });
  await initial.appendContext('Blue.', guest, 'reply');
  expect(live.map((message) => message.author)).toEqual([alice, guest]);
  expect(initial.hasUncommittedChat).toBe(false);
  expect(initial.snapshot().chat?.kickoff).toBeUndefined();
  expect(session.messages).toHaveLength(0);
  const exchange = initial.recentConversation();
  expect(exchange).toEqual([
    { id: 'question', author: 'alice', message: question },
    { id: 'reply', author: 'design', message: 'Blue.' },
  ]);
  initial.close();

  const restored = await openPi(SessionManager.open(session.sessionFile!));
  const reviewer: ConversationMember = { kind: 'agent', id: 'reviewer', name: 'Reviewer', handle: 'review', description: 'Review & assess' };
  const replies: Array<{ id: string; message: string }> = [];
  const surface = await openChatSurface(restored.session, ['Bob'], {
    onBeforePrompt: async () =>
      surface.setConversationDirectory({
        members: [guest],
        affinity: [reviewer.id],
        teams: [],
        humans: [],
        agents: [guest, reviewer, { ...reviewer, id: 'other', handle: 'unrelated' }],
      }),
    onCodingReply: (message, id) => {
      replies.push({ id, message });
    },
  });
  await surface.appendContext('Blue.', guest, 'reply');
  expect(surface.recentConversation()).toEqual(exchange);
  expect(surface.hasUncommittedChat).toBe(false);
  expect(
    surface.history
      .window({ anchor: { kind: 'tail' }, count: 5 })
      .entries.filter((entry) => entry.message)
      .map((entry) => entry.message?.author),
  ).toEqual([alice, guest]);
  let system = '';
  let users: Array<string> = [];
  restored.faux.setResponses([
    (context) => {
      system = getSystemMessageText(getCurrentSystemMessage(context.messages)!);
      users = context.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content, ''));
      return fauxAssistantMessage(fauxToolCall('not_installed', { privateDetail: '@review' }), { stopReason: 'toolUse' });
    },
    fauxAssistantMessage('@review Please check.'),
  ]);
  await surface.dispatch({ type: 'submit_chat_message', message: 'Apply it.', delivery: 'steer' }, { username: 'Bob' });
  await restored.session.waitForIdle();
  expect(users).toEqual(['<author name="Bob"/>\n\nApply it.', `<author name="Alice"/>\n\n${question}`, '<author name="design"/>\n\nBlue.']);
  expect(system).toContain('@design');
  expect(system).toContain('@review');
  expect(system).toContain('Review &amp; assess');
  expect(system).not.toContain('@unrelated');
  const conversation = surface.recentConversation();
  expect(conversation).toEqual([
    ...exchange,
    { id: expect.any(String), author: 'Bob', message: 'Apply it.' },
    { id: expect.any(String), author: 'coding', message: '@review Please check.' },
  ]);
  expect(replies).toEqual([{ id: conversation.at(-1)!.id, message: '@review Please check.' }]);
  expect((await surface.getMessages()).filter((message) => message.author).map((message) => message.author)).toEqual([alice, guest]);
});

it('posts an explicit guest mention during a run and follows up once with the intervening context', async () => {
  const { session, faux } = await openPi();
  const surface = await openChatSurface(session, ['Bob']);
  const guest: ConversationMember = { kind: 'agent', id: 'design', name: 'Designer', handle: 'design' };
  const requests: Array<Array<string>> = [];
  const done = Promise.withResolvers<void>();
  faux.setResponses([
    async (context) => {
      requests.push(context.messages.filter((item) => item.role === 'user').map((item) => contentText(item.content, '')));
      await surface.appendContext('Consider blue.', guest, 'note');
      await surface.appendContext('@coding apply now.', guest, 'wake', true);
      expect(surface.recentConversation().at(-1)?.message).toBe('@coding apply now.');
      return fauxAssistantMessage('Ready.');
    },
    (context) => {
      requests.push(context.messages.filter((item) => item.role === 'user').map((item) => contentText(item.content, '')));
      done.resolve();
      return fauxAssistantMessage('Applied.');
    },
  ]);
  await surface.dispatch({ type: 'submit_chat_message', message: 'Begin.', delivery: 'steer' }, { username: 'Bob' });
  await done.promise;
  await session.waitForIdle();
  await surface.appendContext('@coding apply now.', guest, 'wake', true);
  expect(requests).toEqual([['Begin.'], ['Begin.', '<author name="design"/>\n\n@coding apply now.', '<author name="design"/>\n\nConsider blue.']]);
  expect(surface.recentConversation().map(({ message }) => message)).toEqual(['Begin.', 'Consider blue.', '@coding apply now.', 'Ready.', 'Applied.']);
  expect(surface.hasUncommittedChat).toBe(false);
});

it('addresses live tool calls and their separate persisted results on the same path as a later window read', async () => {
  const { session, faux } = await openPi();
  const surface = await openChatSurface(session, ['Alice']);
  const ids: Array<string | undefined> = [];
  surface.subscribe((event) => {
    if (event.type === 'message_end' && (event.message.role === 'assistant' || event.message.role === 'toolResult')) {
      ids.push(event.message.entryId);
    }
  });
  faux.setResponses([fauxAssistantMessage(fauxToolCall('not_installed', {}), { stopReason: 'toolUse' }), fauxAssistantMessage('Done')]);
  await session.prompt('Try the unavailable tool');
  await session.waitForIdle();
  const entries = surface.history.window({ anchor: { kind: 'tail' }, count: 2 }).entries.filter((entry) => entry.message);
  expect(entries.map((entry) => entry.message?.role)).toEqual(['assistant', 'toolResult', 'assistant']);
  expect(ids).toEqual(entries.map((entry) => entry.id));
  expect(surface.history.reference(entries[1].id)?.ownerEntryId).toBe(entries[0].id);
  await session.navigateTree(entries[0].id);
  expect(surface.history.window({ anchor: { kind: 'tail' }, count: 1 }).entries.map((entry) => entry.id)).toEqual([entries[0].id]);
});

it('rewinds a solo post for editing without replaying it alongside its replacement', async () => {
  const { session, faux } = await openPi();
  const surface = await openChatSurface(session, ['Alice']);
  faux.setResponses([fauxAssistantMessage('First reply.'), fauxAssistantMessage('Second reply.')]);
  const send = async (message: string, delivery: 'steer' | 'nextTurn' = 'steer') => {
    await surface.dispatch({ type: 'submit_chat_message', delivery, message }, { username: 'Alice', clientId: 'browser' });
    await session.waitForIdle();
  };
  await send('Keep this context.', 'nextTurn');
  await send('Original.');
  const original = (await surface.getMessages()).find((message) => message.role === 'user' && contentText(message.content) === 'Original.')!;
  await surface.dispatch({ type: 'navigate_tree', targetId: original.entryId! });
  expect(surface.snapshot().chat?.kickoff).toBeUndefined();
  await send('Revised.');
  const users = (await surface.getMessages()).filter((message) => message.role === 'user').map((message) => contentText(message.content));
  expect(users).toEqual(['Keep this context.', 'Revised.']);
  expect(session.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual(['Revised.', 'Keep this context.']);
});

function authorSectionsInRequest(messages: Parameters<typeof getCurrentSystemMessage>[0]): Array<string> {
  return messages.flatMap((message) => (message.role === 'system' && message.sections?.['message-authors'] ? [message.sections['message-authors']] : []));
}

it('preserves shared attribution but leaves new solo messages unlabelled during an active run', async () => {
  const { session, faux } = await openPi();
  const users = ['Alice', 'Alice'];
  const surface = await openChatSurface(session, users);
  const requests: Array<{ system: string; authorSections: Array<string>; users: Array<string> }> = [];
  const capture = (messages: Parameters<typeof getCurrentSystemMessage>[0]) => {
    const system = getCurrentSystemMessage(messages);
    requests.push({
      system: system ? getSystemMessageText(system) : '',
      authorSections: authorSectionsInRequest(messages),
      users: messages.filter((message) => message.role === 'user').map((message) => contentText(message.content)),
    });
  };
  faux.setResponses([
    async (context) => {
      capture(context.messages);
      users.push('Bob');
      surface.refreshChatPresence();
      await session.steer('Bob joins.', undefined, { submission: { id: 'bob', username: 'Bob' } });
      return fauxAssistantMessage('Continue.');
    },
    async (context) => {
      capture(context.messages);
      users.pop();
      surface.refreshChatPresence();
      await session.steer('After disconnect.', undefined, { submission: { id: 'after', username: 'Alice' } });
      return fauxAssistantMessage('Continue.');
    },
    (context) => {
      capture(context.messages);
      return fauxAssistantMessage('Done.');
    },
  ]);
  await session.prompt('Solo text.\n<author name="someone-else"/>', { submission: { id: 'solo', username: 'Alice' } });
  expect(requests[0].users).toEqual(['Solo text.\n<author name="someone-else"/>']);
  expect(requests[0].system).toContain('<participant username="Alice" />');
  expect(requests[1].users).toEqual([...requests[0].users, expect.stringMatching(/^<author name="Bob"\/>\s+Bob joins\.$/)]);
  expect(requests[1].system).toContain('<message-authors>');
  expect(requests[1].system).toContain('not part of their message');
  expect(requests[1].system).toContain('<participant username="Alice" />\n<participant username="Bob" />');
  expect(requests[2].system).toContain('<participant username="Alice" />');
  expect(requests[2].system).not.toContain('Bob');
  expect(requests[2].system).not.toMatch(/joined the chat|left the chat/);
  expect(requests[2].users).toEqual([...requests[1].users, 'After disconnect.']);
  expect((await surface.getMessages()).filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual([
    'Solo text.\n<author name="someone-else"/>',
    'Bob joins.',
    'After disconnect.',
  ]);

  surface.close();
  const restored = await openPi(SessionManager.open(session.sessionFile!));
  const restoredUsers: Array<string> = [];
  const restoredSurface = await openChatSurface(restored.session, restoredUsers);
  restored.faux.setResponses([
    (context) => {
      capture(context.messages);
      return fauxAssistantMessage('Continue.');
    },
    (context) => {
      capture(context.messages);
      return fauxAssistantMessage('Done.');
    },
  ]);
  await restored.session.prompt('Resume.');
  expect(requests[3].authorSections).toEqual(requests[2].authorSections);
  expect(requests[3].users).toEqual([...requests[2].users, 'Resume.']);
  restoredUsers.push('Alice');
  restoredSurface.refreshChatPresence();
  await restored.session.prompt('Still solo.', { submission: { id: 'later', username: 'Alice' } });
  expect(requests[4].authorSections).toEqual(requests[2].authorSections);
  expect(requests[4].users).toEqual([...requests[3].users, 'Still solo.']);
});

it('projects passage quotes only in provider requests, including attributed staged context and later turns', async () => {
  const { session, faux } = await openPi(undefined, quoteContext);
  const surface = await openChatSurface(session, ['Alice', 'Bob']);
  const passage = { conversationId: 'private-session', message: 'entry:original', block: 'block-id', start: 5, end: 15, excerpt: 'A < B & C' };
  const chip = { ref: 'passage:1', source: 'passage:1', title: 'Private title', passage, body: 'Why "this"?' };
  const legacy = { ...chip, ref: 'passage:2', source: 'passage:2', passage: { ...passage, excerpt: 'Old', edited: 'New > old' }, body: '' };
  const files = [{ name: 'note.txt', bytes: 14, path: '/tmp/pimote/attachments/note.txt' }];
  const starter = withAttachments(encodeReply([chip, legacy], 'Review these.'), files);
  const staged = encodeReply([{ ...chip, body: '' }], '');
  const plain = `Literal example:\n${staged}`;
  const requests: Array<Array<string>> = [];
  const capture = (messages: Parameters<typeof getCurrentSystemMessage>[0]) => {
    requests.push(messages.filter((message) => message.role === 'user').map((message) => contentText(message.content, '')));
  };
  faux.setResponses([
    async (context) => {
      capture(context.messages);
      await surface.dispatch({ type: 'submit_chat_message', delivery: 'steer', message: plain }, { username: 'Bob' });
      return fauxAssistantMessage('Continue.');
    },
    (context) => {
      capture(context.messages);
      return fauxAssistantMessage('Done.');
    },
  ]);
  await surface.dispatch({ type: 'submit_chat_message', delivery: 'nextTurn', message: staged }, { username: 'Alice' });
  await surface.dispatch({ type: 'submit_chat_message', delivery: 'steer', message: starter }, { username: 'Bob' });
  await surface.dispatch({ type: 'run_chat_now' }, { username: 'Bob' });
  await session.waitForIdle();
  const projected = [
    withAttachments(
      '<author name="Bob"/>\n\n<quote>\n  <excerpt>A &lt; B &amp; C</excerpt>\n  <comment>Why &quot;this&quot;?</comment>\n</quote>\n\n<quote>\n  <excerpt>Old</excerpt>\n  <edited>New &gt; old</edited>\n</quote>\n\nReview these.',
      files,
    ),
    '<author name="Alice"/>\n\n<quote>\n  <excerpt>A &lt; B &amp; C</excerpt>\n</quote>',
  ];
  expect(requests).toEqual([projected, [...projected, `<author name="Bob"/>\n\n${plain}`]]);
  const persisted = SessionManager.open(session.sessionFile!).buildSessionContext().messages;
  expect(persisted.filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual([starter, staged, plain]);
  expect((await surface.getMessages()).filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual([staged, starter, plain]);
});

it('leaves answers, diffs and images intact around a quoted passage', async () => {
  const { session, faux } = await openPi(undefined, quoteContext);
  const answer = { ref: 'a', source: 'a', title: 'Ready?', body: 'Yes' };
  const diff = {
    ref: 'd',
    source: 'd',
    title: 'index.ts',
    body: 'Change this.',
    diff: {
      conversationId: 's',
      historyId: 'h',
      from: 0,
      to: 1,
      revision: { through: 1, digest: 'rev' },
      repoId: 'repo',
      fileKey: 'file',
      repoLabel: 'main',
      path: 'index.ts',
      patch: '+ added',
    },
  };
  const quote = { ref: 'p', source: 'p', title: 'Title', body: '', passage: { conversationId: 's', message: 'row:1', block: 'b', start: 0, end: 6, excerpt: 'Quoted' } };
  const requests: Array<UserMessage> = [];
  faux.setResponses([
    (context) => {
      requests.push(...context.messages.filter((message) => message.role === 'user'));
      return fauxAssistantMessage('Done.');
    },
  ]);
  await session.prompt(encodeReply([answer, quote, diff], 'Thanks.'), {
    images: [{ type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=' }],
  });
  expect(contentText(requests[0].content)).toBe(`${encodeReply([answer], '')}\n\n<quote>\n  <excerpt>Quoted</excerpt>\n</quote>\n\n${encodeReply([diff], 'Thanks.')}`);
  expect(requests[0].content).toContainEqual(expect.objectContaining({ type: 'image' }));
});

it('attributes staged and queued messages according to who was present at submission, not delivery', async () => {
  const { session, faux } = await openPi();
  const users = ['Alice'];
  const surface = await openChatSurface(session, users);
  const send = (message: string, delivery: 'nextTurn' | 'steer') =>
    surface.dispatch({ type: 'submit_chat_message', message, delivery }, { username: 'Alice', clientId: 'browser' });
  await send('Solo context.', 'nextTurn');
  users.push('Bob');
  surface.refreshChatPresence();
  await send('Shared start.', 'steer');
  users.pop();
  surface.refreshChatPresence();
  const requests: Array<Array<string>> = [];
  const sections: Array<string | undefined> = [];
  faux.setResponses([
    async (context) => {
      sections.push(getCurrentSystemMessage(context.messages)?.sections?.['message-authors']);
      requests.push(context.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content)));
      users.push('Bob');
      surface.refreshChatPresence();
      await send('Shared steer.', 'steer');
      users.pop();
      surface.refreshChatPresence();
      return fauxAssistantMessage('Continue.');
    },
    (context) => {
      requests.push(context.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content)));
      return fauxAssistantMessage('Done.');
    },
  ]);
  await surface.dispatch({ type: 'run_chat_now' }, { username: 'Alice' });
  await session.waitForIdle();
  expect(sections[0]).toContain('not part of their message');
  expect(sections[0]).not.toContain('Bob');
  expect(requests[0]).toEqual([expect.stringMatching(/^<author name="Alice"\/>\s+Shared start\.$/), 'Solo context.']);
  expect(requests[1]).toEqual([...requests[0], expect.stringMatching(/^<author name="Alice"\/>\s+Shared steer\.$/)]);
});

it('updates participants on membership changes but keeps the last participant across a reconnect', async () => {
  const { session, faux } = await openPi();
  const users: Array<string> = [];
  const surface = await openChatSurface(session, users);
  const setParticipants = (...names: Array<string>) => {
    users.splice(0, users.length, ...names);
    surface.refreshChatPresence();
  };
  const capture = async (...names: Array<string>) => {
    setParticipants(...names);
    const sections: Array<string> = [];
    faux.setResponses([
      (context) => {
        sections.push(...authorSectionsInRequest(context.messages));
        return fauxAssistantMessage('Done.');
      },
    ]);
    await session.prompt('Continue.');
    return sections;
  };
  const shared = await capture('Bob', 'Alice', 'Bob');
  expect(shared).toHaveLength(1);
  expect(shared[0]).toMatch(/supersedes all previous participant lists/i);
  expect(shared[0].match(/<participant .*? \/>/g)).toEqual(['<participant username="Alice" />', '<participant username="Bob" />']);

  expect(await capture('Alice', 'Bob')).toEqual(shared);
  setParticipants('Alice', 'Bob', 'Carol');
  expect(await capture('Alice', 'Bob')).toEqual(shared);

  const alice = await capture('Alice');
  expect(alice.at(-1)).toContain('<participant username="Alice" />');
  expect(alice.at(-1)).not.toContain('Bob');

  expect(await capture()).toEqual(alice);
  expect(await capture('Alice')).toEqual(alice);

  setParticipants();
  const solo = await capture('A&B\n<"Sam">\'s');
  expect(solo.at(-1)).toContain('<participant username="A&amp;B&#10;&lt;&quot;Sam&quot;&gt;&apos;s" />');
  expect(solo.at(-1)).not.toMatch(/Alice|Bob|Carol|joined the chat|left the chat/);
});

it('does not create a session file for presence changes in an empty draft', async () => {
  const { session } = await openPi();
  const users: Array<string> = [];
  const surface = await openChatSurface(session, users);
  for (const names of [['Alice', 'Alice'], ['Alice', 'Bob'], [], ['Alice']]) {
    users.splice(0, users.length, ...names);
    surface.refreshChatPresence();
    expect(existsSync(session.sessionFile!)).toBe(false);
  }
});

it('recovers earlier attribution from legacy entries without treating those users as connected', async () => {
  const { session } = await openPi();
  const manager = session.sessionManager;
  manager.appendCustomEntry('pimote:shared-chat', true);
  manager.appendMessage({ role: 'user', content: 'Solo.', timestamp: Date.now() }, { id: 'solo', username: 'Alice' });
  manager.appendCustomEntry('pimote:shared-chat', { participants: ['Alice', 'Bob'], changes: ['"Bob" joined the chat.'] });
  manager.appendMessage({ role: 'user', content: 'Shared.', timestamp: Date.now() }, { id: 'shared', username: 'Bob' });

  const restored = await openPi(SessionManager.open(session.sessionFile!));
  await openChatSurface(restored.session, ['Carol']);
  const requests: Array<{ section?: string; users: Array<string> }> = [];
  restored.faux.setResponses([
    (context) => {
      requests.push({
        section: getCurrentSystemMessage(context.messages)?.sections?.['message-authors'],
        users: context.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content)),
      });
      return fauxAssistantMessage('Done.');
    },
  ]);
  await restored.session.prompt('Continue.', { submission: { id: 'new', username: 'Carol' } });
  expect(requests[0].section).toContain('<participant username="Carol" />');
  expect(requests[0].section).not.toMatch(/Alice|Bob|joined the chat|left the chat/);
  expect(requests[0].users).toEqual(['Solo.', expect.stringMatching(/^<author name="Bob"\/>\s+Shared\.$/), 'Continue.']);
});

it('gives discovery guidance only to the root Manager, not another agent in the same directory', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-manager-discovery-'));
  const root = SessionManager.create(cwd, cwd);
  const discovery = createManagerDiscoveryExtension(root);
  for (const manager of [root, SessionManager.create(cwd, cwd)]) {
    const { session, faux } = await openPi(manager, discovery);
    let guidance: string | undefined;
    faux.setResponses([
      (context) => {
        guidance = getCurrentSystemMessage(context.messages)?.sections?.['manager-discovery'];
        return fauxAssistantMessage('Hello.');
      },
    ]);
    await session.prompt('Where do I start?');
    if (manager === root) {
      expect(guidance).toBeTruthy();
    } else {
      expect(guidance).toBeUndefined();
    }
  }
});

it.each([false, true])('keeps a custom system prompt and adds the author convention only for shared=%s', async (shared) => {
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('before_agent_start', () => ({ systemPrompt: 'Custom system prompt.' }));
  });
  await openChatSurface(session, shared ? ['Alice', 'Bob'] : ['Alice']);
  let system = '';
  faux.setResponses([
    (context) => {
      const current = getCurrentSystemMessage(context.messages);
      system = current ? getSystemMessageText(current) : '';
      return fauxAssistantMessage('Done.');
    },
  ]);
  await session.prompt('Hello.', { submission: { id: 'hello', username: 'Alice' } });
  expect(system).toContain('Custom system prompt.');
  expect(system).toContain('<participant username="Alice" />');
  expect(system.includes('<participant username="Bob" />')).toBe(shared);
  expect(system.includes('<author name=')).toBe(shared);
});

it('starts an idle root with a custom session message without sending it through human input handlers', async () => {
  const inputs: Array<string> = [];
  const triggers: Array<string> = [];
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('input', (event) => {
      inputs.push(event.text);
      return { action: 'handled' };
    });
    pi.on('before_agent_start', (event) => {
      triggers.push(event.messageType);
    });
  });
  const surface = await openChatSurface(session, ['Alice']);
  faux.setResponses([fauxAssistantMessage('Received.')]);
  const sender = { conversationId: 'other', workspacePath: '/project' };
  await expect(surface.receiveConversationMessage(sender, '/compact')).resolves.toBe('started');
  await session.waitForIdle();
  await session.prompt('Human input.');
  expect(inputs).toEqual(['Human input.']);
  expect(triggers).toEqual(['custom']);
  expect(session.messages.filter((message) => message.role === 'user')).toHaveLength(0);
});

it('records posts before the first run and restores ordinary authors without changing saved text', async () => {
  const first = await openPi(undefined, (pi) => {
    pi.on('input', (event) => (event.text === 'Handled.' ? { action: 'handled' } : undefined));
    pi.on('message_end', (event) => {
      if (event.message.role === 'user' && contentText(event.message.content) === 'Start.') {
        return { message: { ...event.message, content: 'Expanded start.' } };
      }
    });
  });
  const { session } = first;
  const surface = await openChatSurface(session, ['Alice', 'Bob']);
  const file = session.sessionFile!;
  const staged: NextTurnUserMessage = {
    role: 'user',
    content: [
      { type: 'text', text: 'Staged.' },
      {
        type: 'image',
        mimeType: 'image/png',
        data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      },
    ],
    timestamp: Date.now(),
    submission: { id: 'staged', username: 'Alice' },
  };
  const postId = session.sessionManager.appendCustomEntry('test-post', staged, { persist: true });
  const posted = SessionManager.open(file);
  expect(posted.getEntry(postId)).toMatchObject({ type: 'custom', data: { submission: staged.submission } });
  expect(posted.buildSessionContext().messages.some((message) => message.role === 'user')).toBe(false);

  const dispositions: Array<string> = [];
  await session.prompt('Handled.', { nextTurnMessages: [staged], preflightResult: (value) => dispositions.push(value) });
  expect(dispositions).toEqual(['handled']);
  expect(
    SessionManager.open(file)
      .buildSessionContext()
      .messages.some((message) => message.role === 'user'),
  ).toBe(false);

  const saved: Array<{ id: string; text: string; username: string }> = [];
  session.subscribe((event) => {
    if (event.type !== 'message_persisted') {
      return;
    }
    const entry = SessionManager.open(file).getEntry(event.entryId);
    expect(entry).toMatchObject({ type: 'message', submission: event.submission });
    if (entry?.type !== 'message' || entry.message.role !== 'user') {
      return;
    }
    saved.push({ id: event.submission.id, username: event.submission.username, text: contentText(entry.message.content) });
  });
  const requests: Array<Array<UserMessage>> = [];
  first.faux.setResponses([
    (context) => {
      requests.push(context.messages.filter((message) => message.role === 'user'));
      return fauxAssistantMessage('Done.');
    },
  ]);
  await session.prompt('Start.', { submission: { id: 'starter', username: 'Bob' }, nextTurnMessages: [staged] });
  expect(saved).toEqual([
    { id: 'starter', text: 'Expanded start.', username: 'Bob' },
    { id: 'staged', text: 'Staged.', username: 'Alice' },
  ]);
  expect(requests[0].map((message) => contentText(message.content))).toEqual([expect.stringMatching(/Bob[\s\S]*Expanded start\./), expect.stringMatching(/Alice[\s\S]*Staged\./)]);
  expect(requests[0][1].content).toContainEqual(expect.objectContaining({ type: 'image' }));
  surface.close();
  session.dispose();
  sessions.delete(session);

  const restored = await openPi(SessionManager.open(file));
  const restoredUsers = ['Alice'];
  const restoredSurface = await openChatSurface(restored.session, restoredUsers);
  const systems: Array<string> = [];
  const captureRestored = async () => {
    restored.faux.setResponses([
      (context) => {
        requests.push(context.messages.filter((message) => message.role === 'user'));
        systems.push(getSystemMessageText(getCurrentSystemMessage(context.messages)!));
        return fauxAssistantMessage('Done again.');
      },
    ]);
    await restored.session.prompt('Continue.', { submission: { id: `next-${systems.length}`, username: 'Alice' } });
  };
  await captureRestored();
  expect(systems[0]).toContain('<participant username="Alice" />');
  expect(systems[0]).not.toContain('Bob');
  expect(requests[1].map((message) => contentText(message.content))).toEqual([...requests[0].map((message) => contentText(message.content)), 'Continue.']);
  expect((await restoredSurface.getMessages()).filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual([
    'Expanded start.',
    'Staged.',
    'Continue.',
  ]);

  restoredUsers.push('Carol');
  restoredSurface.refreshChatPresence();
  await captureRestored();
  expect(systems[1]).toContain('<participant username="Alice" />\n<participant username="Carol" />');
  expect(systems[1]).not.toContain('Bob');
  expect(contentText(requests[2][2].content)).toBe('Continue.');
  expect(requests[2].slice(0, 2).map((message) => contentText(message.content))).toEqual([
    expect.stringMatching(/^<author name="Bob"\/>\s+Expanded start\.$/),
    expect.stringMatching(/^<author name="Alice"\/>\s+Staged\.$/),
  ]);
});

it.each([
  { guarded: true, firstDelivery: 1 },
  { guarded: false, firstDelivery: 0 },
])('runs the first steering poll at the correct boundary when guarded is $guarded', async ({ guarded, firstDelivery }) => {
  const turnStarted = Promise.withResolvers<void>();
  const releaseTurn = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('turn_start', () => {
      turnStarted.resolve();
      return releaseTurn.promise;
    });
  });
  const requests: Array<Array<string>> = [];
  faux.setResponses([
    (context) => {
      requests.push(context.messages.flatMap((message) => (message.role === 'user' ? [contentText(message.content)] : [])));
      return fauxAssistantMessage('First reply.');
    },
    (context) => {
      requests.push(context.messages.flatMap((message) => (message.role === 'user' ? [contentText(message.content)] : [])));
      return fauxAssistantMessage('Steer reply.');
    },
  ]);
  const run = session.prompt(
    'Starter.',
    guarded
      ? {
          submission: { id: 'starter', username: 'Alice' },
          nextTurnMessages: [{ role: 'user', content: 'Committed context.', timestamp: Date.now() }],
        }
      : undefined,
  );
  try {
    await turnStarted.promise;
    expect(await session.steer('Late steer.', undefined, { submission: { id: 'late', username: 'Bob' } })).toBe('queued');
    releaseTurn.resolve();
    await run;
    expect(requests.findIndex((messages) => messages.some((message) => message.includes('Late steer.')))).toBe(firstDelivery);
    if (guarded) {
      expect(requests[0]).toEqual([expect.stringContaining('Starter.'), 'Committed context.']);
    }
  } finally {
    releaseTurn.resolve();
    await run;
  }
});

it.each(['chat', 'legacy'])('advances %s authors at kickoff or queue acceptance, never again on recall or consumption', async (route) => {
  const { session, faux } = await openPi();
  const delivered: Array<string> = [];
  const pending: Array<boolean> = [];
  const surface = await openChatSurface(session, ['Alice', 'Bob', 'Reader'], {
    rotationDispatch: (users) => delivered.push(...users),
    rotationPending: (value) => pending.push(value),
  });
  const caller = (username: string) => ({ username, clientId: 'browser-' + username });
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const atRequest: Array<Array<string>> = [];
  faux.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage('First reply.');
    },
    () => {
      atRequest.push([...delivered]);
      return fauxAssistantMessage('Steer reply.');
    },
    () => {
      atRequest.push([...delivered]);
      return fauxAssistantMessage('Follow-up reply.');
    },
  ]);
  const steer = (username: string) =>
    surface.dispatch(route === 'chat' ? { type: 'submit_chat_message', delivery: 'steer', message: 'Same.' } : { type: 'steer', message: 'Same.' }, caller(username));
  try {
    await surface.dispatch({ type: 'submit_chat_message', delivery: 'nextTurn', message: 'Context.' }, caller('Bob'));
    expect(delivered).toEqual([]);
    await surface.dispatch({ type: 'prompt', message: 'Start.' }, caller('Alice'));
    await started.promise;
    expect([...delivered].sort()).toEqual(['Alice', 'Bob']);
    await steer('Bob');
    expect(delivered.slice(2)).toEqual(['Bob']);
    await steer('Reader');
    expect(delivered.slice(2)).toEqual(['Bob', 'Reader']);
    if (route === 'chat') {
      const submissionId = surface.snapshot().chat!.pending.find((post) => post.username === 'Reader')!.submissionId;
      await surface.dispatch({ type: 'recall_chat_message', submissionId }, caller('Reader'));
    } else {
      await surface.dispatch({ type: 'dequeue_steering', message: 'Same.' }, caller('Reader'));
    }
    await surface.dispatch(route === 'chat' ? { type: 'submit_chat_message', delivery: 'followUp', message: 'Same.' } : { type: 'follow_up', message: 'Same.' }, caller('Alice'));
    expect(delivered.slice(2)).toEqual(['Bob', 'Reader', 'Alice']);
    expect(pending.at(-1)).toBe(true);
  } finally {
    release.resolve();
    await session.waitForIdle();
  }
  expect(atRequest).toEqual([delivered, delivered]);
  expect(delivered).toHaveLength(5);
  expect(pending.at(-1)).toBe(false);
});

it('recalls only the chosen native queue item, and stops recall when Pi takes it', async () => {
  const { session, faux } = await openPi();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage('First reply.');
    },
    fauxAssistantMessage('Steer reply.'),
    fauxAssistantMessage('Follow-up reply.'),
  ]);
  session.setSteeringMode('all');
  const taken: Array<string> = [];
  const persisted: Array<string> = [];
  session.subscribe((event) => {
    if (event.type === 'queued_user_message_taken') {
      expect(session.recallUserMessage(event.submission.id)).toBe(false);
      if (event.submission.id === 'keep') {
        expect(session.recallUserMessage('also-keep')).toBe(false);
      }
      expect(persisted).not.toContain(event.submission.id);
      taken.push(event.submission.id);
    }
    if (event.type === 'message_persisted') {
      persisted.push(event.submission.id);
    }
  });
  const firstRun = session.prompt('Start.');
  try {
    await started.promise;
    await session.followUp('Same text.', undefined, { submission: { id: 'follow-up', username: 'Alice' } });
    await session.steer('Same text.', undefined, { submission: { id: 'recall', username: 'Alice' } });
    await session.steer('Same text.', undefined, { submission: { id: 'keep', username: 'Bob' } });
    await session.steer('Same text.', undefined, { submission: { id: 'also-keep', username: 'Alice' } });
    await session.steer('Same text.');
    expect(session.recallUserMessage('recall')).toBe(true);
    expect(session.recallUserMessage('recall')).toBe(false);
    expect(session.dequeueSteeringMessage('Same text.')).toBe('Same text.');
    expect(session.dequeueSteeringMessage('Same text.')).toBeUndefined();
    expect(new Set(session.getQueuedUserMessageIds())).toEqual(new Set(['follow-up', 'keep', 'also-keep']));
  } finally {
    release.resolve();
    await firstRun;
  }
  expect(taken).toEqual(['keep', 'also-keep', 'follow-up']);
  expect(persisted).toEqual(['keep', 'also-keep', 'follow-up']);
  expect(session.getQueuedUserMessageIds()).toEqual([]);
});

it('does not admit a steer into a different fresh run after input preflight', async () => {
  const inputStarted = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('input', async (event) => {
      if (event.text === 'Slow steer.') {
        inputStarted.resolve();
        await releaseInput.promise;
      }
    });
  });
  const firstStarted = Promise.withResolvers<void>();
  const finishFirst = Promise.withResolvers<void>();
  const secondStarted = Promise.withResolvers<void>();
  const finishSecond = Promise.withResolvers<void>();
  faux.setResponses([
    async () => {
      firstStarted.resolve();
      await finishFirst.promise;
      return fauxAssistantMessage('First reply.');
    },
    async () => {
      secondStarted.resolve();
      await finishSecond.promise;
      return fauxAssistantMessage('Second reply.');
    },
  ]);
  const first = session.prompt('First run.');
  try {
    await firstStarted.promise;
    const admission = session.steer('Slow steer.', undefined, { submission: { id: 'slow', username: 'Bob' } });
    await inputStarted.promise;
    finishFirst.resolve();
    await first;

    const second = session.prompt('Second run.');
    try {
      await secondStarted.promise;
      releaseInput.resolve();
      expect(await admission).toBe('idle');
      expect(session.getQueuedUserMessageIds()).not.toContain('slow');
    } finally {
      finishSecond.resolve();
      await second;
    }
  } finally {
    releaseInput.resolve();
    finishFirst.resolve();
    await first;
  }
});

it('does not strand attributed input when preflight and settlement finish together', async () => {
  const settling = Promise.withResolvers<void>();
  const finishSettlement = Promise.withResolvers<void>();
  const inputStarted = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('agent_before_settle', () => {
      settling.resolve();
      return finishSettlement.promise;
    });
    pi.on('input', (event) => {
      if (event.text === 'Late input.') {
        inputStarted.resolve();
        return releaseInput.promise;
      }
    });
  });
  faux.setResponses([fauxAssistantMessage('Done.'), fauxAssistantMessage('Continued.')]);
  const persisted: Array<string> = [];
  session.subscribe((event) => {
    if (event.type === 'message_persisted') {
      persisted.push(event.submission.id);
    }
  });
  const run = session.prompt('Start.');
  try {
    await settling.promise;
    const late = session.followUp('Late input.', undefined, { submission: { id: 'late', username: 'Bob' } });
    await inputStarted.promise;
    finishSettlement.resolve();
    releaseInput.resolve();
    const admission = await late;
    await run;
    expect(admission).toMatch(/^(queued|idle)$/);
    expect(persisted).toEqual(admission === 'queued' ? ['late'] : []);
    expect(session.getQueuedUserMessageIds()).not.toContain('late');
  } finally {
    finishSettlement.resolve();
    releaseInput.resolve();
    await run;
  }
});

it('settles normally if recall removes the last item before Pi selects it', async () => {
  const settling = Promise.withResolvers<void>();
  const finishSettlement = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('agent_before_settle', () => {
      settling.resolve();
      return finishSettlement.promise;
    });
  });
  faux.setResponses([fauxAssistantMessage('Done.'), fauxAssistantMessage('Continued.')]);
  let taken = false;
  session.subscribe((event) => {
    if (event.type === 'queued_user_message_taken' && event.submission.id === 'last') {
      taken = true;
    }
  });
  const run = session.prompt('Start.');
  try {
    await settling.promise;
    expect(await session.followUp('Last item.', undefined, { submission: { id: 'last', username: 'Bob' } })).toBe('queued');
    finishSettlement.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(session.recallUserMessage('last')).toBe(!taken);
    await expect(run).resolves.toBeUndefined();
    expect(session.getQueuedUserMessageIds()).toEqual([]);
  } finally {
    finishSettlement.resolve();
    await run.catch(() => undefined);
  }
});

it.each(['agent_end', 'agent_before_settle'] as const)('accepts a new post during Stop at %s and starts it once the old run settles', async (boundary) => {
  const finishing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    const hold = () => {
      finishing.resolve();
      return release.promise;
    };
    if (boundary === 'agent_end') {
      pi.on('agent_end', hold);
    } else {
      pi.on('agent_before_settle', hold);
    }
  });
  const surface = await openChatSurface(session, ['Alice']);
  const caller = { username: 'Alice', clientId: 'browser' };
  const restarted = Promise.withResolvers<void>();
  faux.setResponses([
    fauxAssistantMessage('First reply.'),
    () => {
      restarted.resolve();
      return fauxAssistantMessage('Second reply.');
    },
  ]);
  const run = session.prompt('First.');
  await finishing.promise;
  const stop = surface.dispatch({ type: 'abort' }, caller);
  try {
    await surface.dispatch({ type: 'submit_chat_message', delivery: 'steer', message: 'Second.' }, caller);
    expect(
      surface
        .snapshot()
        .messages.filter((message) => message.role === 'user')
        .map((message) => contentText(message.content)),
    ).toEqual(['First.', 'Second.']);
    expect(faux.state.callCount).toBe(1);
  } finally {
    release.resolve();
    await Promise.all([run, stop]);
  }
  await restarted.promise;
  await session.waitForIdle();
  expect(session.messages.filter((message) => message.role === 'user').map((message) => contentText(message.content))).toEqual(['First.', 'Second.']);
  expect(faux.state.callCount).toBe(2);
});

it('rejects attributed queue admission before or during preflight when the original run is aborted', async () => {
  const settling = Promise.withResolvers<void>();
  const finishRun = Promise.withResolvers<void>();
  const inputStarted = Promise.withResolvers<void>();
  const releaseInput = Promise.withResolvers<void>();
  const { session, faux } = await openPi(undefined, (pi) => {
    pi.on('agent_end', async () => {
      settling.resolve();
      await finishRun.promise;
    });
    pi.on('input', async (event) => {
      if (event.text === 'Late input.') {
        return { action: 'handled' };
      }
      if (event.text === 'Slow input.') {
        inputStarted.resolve();
        await releaseInput.promise;
      }
    });
  });
  faux.setResponses([fauxAssistantMessage('Done.')]);
  const run = session.prompt('Start.');
  try {
    await settling.promise;
    const slow = session.followUp('Slow input.', undefined, { submission: { id: 'slow', username: 'Bob' } });
    await inputStarted.promise;
    session.clearQueue();
    const abort = session.abort();
    try {
      expect(await session.steer('Late input.', undefined, { submission: { id: 'late', username: 'Alice' } })).toBe('aborted');
      releaseInput.resolve();
      expect(await slow).toBe('aborted');
      expect(session.getQueuedUserMessageIds()).toEqual([]);
    } finally {
      finishRun.resolve();
      await abort;
    }
  } finally {
    releaseInput.resolve();
    finishRun.resolve();
    await run;
  }
});

it('expands a prompt template without invoking input hooks or running a registered command', async () => {
  const effects: Array<string> = [];
  const template = {
    name: 'brief',
    description: 'Create a brief',
    content: 'Summarize $1.',
    filePath: '<brief>',
    sourceInfo: createSyntheticSourceInfo('<brief>', { source: 'test' }),
  };
  const { session } = await openPi(
    undefined,
    (pi) => {
      pi.on('input', (event) => {
        effects.push(event.text);
        return { action: 'handled' };
      });
      pi.registerCommand('brief', {
        handler: async (args) => {
          effects.push(args);
        },
      });
    },
    [template],
  );
  expect(session.expandPromptText('/brief "the changes"')).toBe('Summarize the changes.');
  expect(session.expandPromptText('Unchanged.')).toBe('Unchanged.');
  expect(effects).toEqual([]);
});

it('reports preflight failure to the caller when an attributed prompt arrives during settlement', async () => {
  const { session, faux } = await openPi();
  faux.setResponses([fauxAssistantMessage('Done.')]);
  const dispositions: Array<string> = [];
  const result = Promise.withResolvers<unknown>();
  const unsubscribe = session.subscribe((event) => {
    if (event.type !== 'agent_settled') {
      return;
    }
    unsubscribe();
    session.agent.state.model = { ...faux.getModel(), provider: 'unconfigured-test-provider' };
    void session
      .prompt('Deferred.', { submission: { id: 'deferred', username: 'Bob' }, preflightResult: (value) => dispositions.push(value) })
      .then(result.resolve, result.resolve);
  });
  await session.prompt('Start.');
  expect(await result.promise).toBeInstanceOf(Error);
  expect(dispositions).toEqual([]);
  expect(faux.state.callCount).toBe(1);
});
