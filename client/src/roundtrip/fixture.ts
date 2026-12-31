import { Type } from 'typebox';
import type { AgentSession, ExtensionAPI, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type {
  AgentPath,
  SubagentJsonObject,
  SubagentJsonValue,
  SubagentLease,
  SubagentMessageInput,
  SubagentNodeSnapshot,
  SubagentPresentation,
  SubagentPresentationData,
  SubagentPresentationProvider,
  SubagentPresentationState,
  SubagentPresenters,
  SubagentToolCallInput,
} from '@pimote/sdk/subagents';

/** A presented tool: streams progress and returns final details. */
export const SEND_TOOL = 'fixture_send';
/** A tool no presenter covers. */
export const NATIVE_TOOL = 'fixture_native';
/** The custom message type the presenters cover. */
export const SUBAGENTS_TYPE = 'subagents';
/** A `fixture_send` target that makes the presenter throw. */
export const EXPLODE_TARGET = 'explode';

/** Full progress state of one `fixture_send` call, sent with every update. */
export type SendProgress = { phase: 'waiting' | 'responding'; response: string };

/** One `subagents` custom message: messages other agents sent this one. */
export type SubagentsDetails = { received: Array<{ from: Array<string>; message: string }> };

type SendData = Extract<SubagentPresentationData, { operation: 'send' }>;
type ReceivedData = Extract<SubagentPresentationData, { operation: 'message_received' }>;

/** A `fixture_send` execution the test drives. */
export interface FixtureCall {
  readonly conversationId: string;
  readonly toolCallId: string;
  readonly to: string;
  readonly message: string;
  /** Report the full current state through `onUpdate`. */
  progress(progress: SendProgress): void;
  complete(response: string): void;
  fail(message: string): void;
}

export interface Fixture {
  readonly presenters: SubagentPresenters;
  /** Inline extension that registers the fixture tools and keeps its API. */
  extension(onApi: (api: ExtensionAPI) => void): ExtensionFactory;
  /** Started `fixture_send` calls, in start order. */
  readonly calls: ReadonlyArray<FixtureCall>;
  /** The started call with this id, if any. */
  call(toolCallId: string): FixtureCall | undefined;
}

function isJsonObject(value: SubagentJsonValue | undefined): value is SubagentJsonObject {
  return typeof value === 'object' && value !== null && !isJsonArray(value);
}

function isJsonArray(value: SubagentJsonValue | undefined): value is ReadonlyArray<SubagentJsonValue> {
  return Array.isArray(value);
}

function text(value: SubagentJsonValue | undefined): string {
  return typeof value === 'string' ? value : '';
}

function readProgress(value: SubagentJsonValue | undefined): SendProgress | undefined {
  if (!isJsonObject(value) || typeof value.response !== 'string') {
    return undefined;
  }
  if (value.phase !== 'waiting' && value.phase !== 'responding') {
    return undefined;
  }
  return { phase: value.phase, response: value.response };
}

function sendCard(ownerPath: AgentPath, state: SubagentPresentationState, parameters: SendData['parameters'], result: SendData['result']): SubagentPresentation {
  return { kind: 'send', state, path: ownerPath, data: { operation: 'send', parameters, result } };
}

function presentSend(input: SubagentToolCallInput): SubagentPresentation | undefined {
  const to = text(input.args.to);
  if (to === EXPLODE_TARGET) {
    throw new Error('fixture presenter failure');
  }
  const parameters = { to, message: text(input.args.message), expectResponse: true };
  const execution = input.execution;
  switch (execution.state) {
    case 'pending':
      return sendCard(input.ownerPath, 'active', parameters, { phase: 'sending' });
    case 'running': {
      const progress = readProgress(execution.progress);
      return sendCard(input.ownerPath, 'active', parameters, progress ?? { phase: 'sending' });
    }
    case 'complete': {
      const details = execution.details;
      const response = isJsonObject(details) ? text(details.response) : execution.text;
      return sendCard(input.ownerPath, 'complete', parameters, { phase: 'complete', response });
    }
    case 'error':
      return sendCard(input.ownerPath, 'error', parameters, { phase: 'complete', error: execution.text });
    case 'aborted':
      return sendCard(input.ownerPath, 'aborted', parameters, { phase: 'sending' });
  }
}

function presentReceived(input: SubagentMessageInput): ReadonlyArray<SubagentPresentation> | undefined {
  const details = input.details;
  if (!isJsonObject(details) || !isJsonArray(details.received)) {
    return undefined;
  }
  const cards: Array<SubagentPresentation> = [];
  for (const item of details.received) {
    if (!isJsonObject(item) || !isJsonArray(item.from) || typeof item.message !== 'string') {
      return undefined;
    }
    const from = item.from.filter((part): part is string => typeof part === 'string');
    const data: ReceivedData = { operation: 'message_received', parameters: { from, message: item.message, expectResponse: false }, result: {} };
    cards.push({ kind: 'message_received', state: 'complete', path: input.ownerPath, data });
  }
  return cards;
}

function progressJson(progress: SendProgress): SubagentJsonObject {
  return { phase: progress.phase, response: progress.response };
}

export function createFixture(): Fixture {
  const calls: Array<FixtureCall> = [];
  /** Last `onUpdate` details per `conversationId:toolCallId`, cleared when the call ends. */
  const running = new Map<string, SubagentJsonObject>();

  const presenters: SubagentPresenters = {
    toolNames: [SEND_TOOL],
    customTypes: [SUBAGENTS_TYPE],
    presentToolCall: (input) => (input.toolName === SEND_TOOL ? presentSend(input) : undefined),
    presentMessage: (input) => (input.customType === SUBAGENTS_TYPE ? presentReceived(input) : undefined),
    runningToolProgress: ({ conversationId, toolCallId }) => running.get(`${conversationId}:${toolCallId}`),
  };

  const extension =
    (onApi: (api: ExtensionAPI) => void): ExtensionFactory =>
    (pi) => {
      onApi(pi);
      pi.registerTool({
        name: SEND_TOOL,
        label: 'Send',
        description: 'Send a message to another agent and wait for the response.',
        parameters: Type.Object({ to: Type.String(), message: Type.String() }),
        execute: (toolCallId, params, signal, onUpdate, ctx) => {
          const conversationId = ctx.sessionManager.getSessionId();
          const key = `${conversationId}:${toolCallId}`;
          return new Promise((resolve, reject) => {
            let ended = false;
            const end = (): boolean => {
              if (ended) {
                return false;
              }
              ended = true;
              running.delete(key);
              return true;
            };
            signal?.addEventListener(
              'abort',
              () => {
                if (end()) {
                  reject(new Error('send aborted'));
                }
              },
              { once: true },
            );
            calls.push({
              conversationId,
              toolCallId,
              to: params.to,
              message: params.message,
              progress: (progress) => {
                if (ended) {
                  return;
                }
                const details = progressJson(progress);
                running.set(key, details);
                onUpdate?.({ content: [{ type: 'text', text: progress.response }], details });
              },
              complete: (response) => {
                if (end()) {
                  resolve({ content: [{ type: 'text', text: response }], details: { response } });
                }
              },
              fail: (message) => {
                if (end()) {
                  reject(new Error(message));
                }
              },
            });
          });
        },
      });
      pi.registerTool({
        name: NATIVE_TOOL,
        label: 'Native',
        description: 'Echo a value.',
        parameters: Type.Object({ value: Type.String() }),
        execute: async (_toolCallId, params) => ({ content: [{ type: 'text', text: `echo:${params.value}` }], details: { echoed: params.value } }),
      });
    };

  return {
    presenters,
    extension,
    calls,
    call: (toolCallId) => calls.find((call) => call.toolCallId === toolCallId),
  };
}

/** Send a `subagents` custom message the presenters turn into cards. */
export function sendSubagentsMessage(api: ExtensionAPI, details: SubagentsDetails, options?: { deliverAs?: 'steer' | 'followUp' | 'nextTurn' }): void {
  const content = details.received.map((item) => `${item.from.join('/')}: ${item.message}`).join('\n');
  api.sendMessage({ customType: SUBAGENTS_TYPE, content, details, display: true }, options);
}

const ZERO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };

async function unsupported(): Promise<never> {
  throw new Error('not supported by the fixture provider');
}

/**
 * One child at `path` whose lease lends a real session. Topology never
 * changes; controls the scenarios do not use reject.
 */
export function createFixtureProvider(presenters: SubagentPresenters, path: AgentPath, child: AgentSession): SubagentPresentationProvider {
  const incarnation = `${path.join('/')}-incarnation`;
  const node: SubagentNodeSnapshot = {
    path,
    incarnation,
    conversationId: child.sessionId,
    state: 'running',
    usage: ZERO_USAGE,
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
  };
  return {
    presenters,
    snapshot: () => ({ sequence: 1, ready: true, nodes: [node] }),
    subscribe: () => () => undefined,
    acquire: async (ref) => {
      if (ref.incarnation !== incarnation || ref.path.join('/') !== path.join('/')) {
        throw new Error('stale child incarnation');
      }
      const lease: SubagentLease = {
        path,
        incarnation,
        session: child,
        capabilities: { operations: ['state', 'meta'] },
        subscribe: () => () => undefined,
        release: () => undefined,
      };
      return lease;
    },
    teardown: unsupported,
    stop: unsupported,
    setHold: unsupported,
    resurrect: unsupported,
  };
}
