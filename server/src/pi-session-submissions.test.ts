import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { contentText, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai';
import type { UserMessage } from '@earendil-works/pi-ai';
import { createAgentSession, createSyntheticSourceInfo, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { AgentSession, ExtensionFactory, NextTurnUserMessage, PromptTemplate } from '@earendil-works/pi-coding-agent';

const directories = new Set<string>();
const sessions = new Set<AgentSession>();

afterEach(async () => {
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
  session.dispose();
  sessions.delete(session);

  const restored = await openPi(SessionManager.open(file));
  restored.faux.setResponses([
    (context) => {
      requests.push(context.messages.filter((message) => message.role === 'user'));
      return fauxAssistantMessage('Done again.');
    },
  ]);
  await restored.session.prompt('Continue.');
  expect(requests[1].map((message) => contentText(message.content))).toEqual([
    expect.stringMatching(/Bob[\s\S]*Expanded start\./),
    expect.stringMatching(/Alice[\s\S]*Staged\./),
    'Continue.',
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
