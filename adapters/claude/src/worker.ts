import { parentPort } from 'node:worker_threads';
import type { ExternalHarnessSession, ExternalPermissionRequest, ExternalQuestion } from '@pimote/sdk/pimote';
import type { Action, FromWorker, Reply, Snapshot, Startup, ToWorker } from './protocol.js';
import { openClaudeSession } from './runtime.js';

const lifetime = new AbortController();
const port = parentPort;
if (!port) {
  throw new Error('Claude Agent requires a session worker.');
}
const startup = await new Promise<Startup>((resolve) => {
  port.once('message', resolve);
});
const send = (message: FromWorker) => port.postMessage(message);
const dialogs = new Map<number, (answer?: boolean | string) => void>();
let nextDialog = 0;

function ask(request: ExternalPermissionRequest | ExternalQuestion): Promise<boolean | string | undefined> {
  const id = ++nextDialog;
  const signal = request.signal ? AbortSignal.any([lifetime.signal, request.signal]) : lifetime.signal;
  if (signal.aborted) {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    const dismiss = () => {
      send({ type: 'dismiss', id });
      dialogs.delete(id);
      resolve(undefined);
    };
    signal.addEventListener('abort', dismiss, { once: true });
    dialogs.set(id, (value) => {
      signal.removeEventListener('abort', dismiss);
      dialogs.delete(id);
      resolve(value);
    });
    if ('options' in request) {
      const { title, options, allowCustomAnswer } = request;
      send({ type: 'question', id, request: { title, options, allowCustomAnswer } });
    } else {
      const { title, details } = request;
      send({ type: 'permission', id, request: { title, details } });
    }
  });
}

function snapshot(session: ExternalHarnessSession): Snapshot {
  return { models: session.models?.snapshot(), thinking: session.thinking?.snapshot(), title: session.title, promptCommands: session.promptCommands };
}

async function invoke(session: ExternalHarnessSession, action: Action): Promise<Partial<Pick<Reply, 'outcome' | 'forkId'>>> {
  switch (action.type) {
    case 'prompt':
      return { outcome: await session.prompt(...action.args) };
    case 'steer':
      if (!session.steer) {
        throw new Error('Steer is unavailable.');
      }
      await session.steer(...action.args);
      return {};
    case 'cancel':
      await session.cancel();
      return {};
    case 'select': {
      const control = session[action.setting];
      if (!control) {
        throw new Error('Setting is unavailable.');
      }
      await control.select(action.choice);
      return {};
    }
    case 'fork':
      if (!session.forkConversation) {
        throw new Error('Fork is unavailable.');
      }
      return { forkId: await session.forkConversation() };
  }
}

interface LiveState {
  session?: ExternalHarnessSession;
}
const state: LiveState = {};
const opening = openClaudeSession(
  {
    ...startup.open,
    signal: lifetime.signal,
    emit(event) {
      if (lifetime.signal.aborted) {
        return;
      }
      const changed = event.type === 'settings_changed' || event.type === 'models_changed' || event.type === 'commands_changed' || event.type === 'title_changed';
      send({ type: 'event', event, snapshot: changed && state.session ? snapshot(state.session) : undefined });
    },
    async requestPermission(request) {
      return (await ask(request)) === true;
    },
    async askQuestion(question) {
      const answer = await ask(question);
      return typeof answer === 'string' ? answer : undefined;
    },
    onExit() {
      if (!lifetime.signal.aborted) {
        send({ type: 'exit' });
      }
    },
  },
  startup.config,
);

async function handle(message: ToWorker) {
  if (message.type === 'close') {
    lifetime.abort();
    try {
      await (await opening).dispose();
    } finally {
      port?.close();
    }
    return;
  }
  if (message.type === 'answer') {
    dialogs.get(message.id)?.(message.value);
    return;
  }
  const session = await opening;
  const { id, action } = message;
  try {
    const result = await invoke(session, action);
    send({ type: 'reply', id, ...result, snapshot: snapshot(session) });
  } catch {
    send({ type: 'reply', id, failed: true, snapshot: snapshot(session) });
  }
}

// Cancel, steer, and dialog responses must be delivered while prompt() is outstanding.
port.on('message', (message: ToWorker) => {
  void handle(message).catch(() => {
    if (!lifetime.signal.aborted) {
      send({ type: 'exit' });
    }
  });
});
try {
  const session = await opening;
  state.session = session;
  if (!lifetime.signal.aborted) {
    const { externalId, acceptsImages, acceptsPromptContext, readsFolderInstructions, acceptsFileReferences } = session;
    send({
      type: 'ready',
      identity: {
        externalId,
        acceptsImages,
        acceptsPromptContext,
        readsFolderInstructions,
        acceptsFileReferences,
        canFork: !!session.forkConversation,
        canSteer: !!session.steer,
      },
      snapshot: snapshot(session),
    });
  }
} catch {
  if (!lifetime.signal.aborted) {
    send({ type: 'exit' });
  }
}
