import type { ToolRegistry } from './registry.js';
import { arr, bool, compile, int, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { Static, StaticObject } from '@earendil-works/pi-schema';
import { raceSignal } from '../concurrency.js';
import { qualifyId, qualifyPath } from '../federation/identity.js';
import type { QueuePeers } from '../federation/queue-link.js';
import { phase, queueTarget, requestAction } from './queue-actions.js';
import { toolObject } from '../tool-parameters.js';
import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { ManagerToolContext } from './types.js';

const sessionId = str({ minLength: 1, description: 'Persistent root session ID from Pimote.' });
const scope = oneOf(['session', 'task'], { description: 'Archive just this session or retire its entire task.' });
const acceptFields = { sessionId, scope, reviewToken: str({ minLength: 1, description: 'Review token for the selected scope from completion inspection.' }) };
const inspection = obj({
  sessionId: str(),
  workspacePath: str(),
  phase,
  since: int(),
  task: opt(obj({ id: str(), name: str(), remaining: int(), allDone: bool(), taskGoalComplete: opt(bool()) })),
  options: arr(union([obj({ scope, reviewToken: str() }), obj({ scope, blocked: str() })])),
});
const accepted = obj({ sessionId: str(), scope, archivedCount: int(), taskId: opt(str()) });
const unarchived = obj({ sessionId: str(), workspacePath: str(), changed: bool() });

const inspectionResponse = compile(inspection);
const acceptedResponse = compile(accepted);

export interface CompletionPort {
  inspect(id: string, signal?: AbortSignal): Promise<Static<typeof inspection>>;
  accept(request: StaticObject<typeof acceptFields>, signal?: AbortSignal): Promise<Static<typeof accepted>>;
  unarchive(id: string, signal?: AbortSignal): Promise<Static<typeof unarchived>>;
}

export function registerCompletionTools(pi: ToolRegistry, { completion, queue, serverId = '' }: ManagerToolContext) {
  if (!completion) {
    return;
  }
  async function run(id: string, signal: AbortSignal | undefined, operation: (sessionId: string, remote: string, peers?: QueuePeers) => Promise<{ sessionId: string }>) {
    signal?.throwIfAborted();
    try {
      const boundUsername = queue?.monitoring?.() ? queue.requester?.() : undefined;
      const peers = boundUsername === undefined ? undefined : queue?.peers;
      const { sessionId, remote } = queueTarget(serverId, peers, id);
      if (!remote && boundUsername !== undefined && !queue?.rotation.workRows(boundUsername).some((row) => row.sessionId === sessionId)) {
        return errorToolResult('Open this session in the caller’s queue first.');
      }
      const result = await operation(sessionId, remote, peers);
      if (remote && result.sessionId !== sessionId) {
        throw new Error('The completion response is for a different session.');
      }
      return jsonToolResult({ ...result, sessionId: qualifyId(remote || serverId, result.sessionId) });
    } catch (error) {
      signal?.throwIfAborted();
      return errorToolResult(error instanceof Error ? error.message : String(error));
    }
  }
  pi.registerTool({
    name: 'pimote_inspect_completion',
    label: 'Inspect completion',
    exposure: 'direct',
    promptSnippet: 'Check Done status and available archive scopes before accepting work.',
    description:
      'Returns sessionId, workspacePath, phase, since (Unix milliseconds or zero if unknown), optional task summary and scope options. Each option has a reviewToken or a blocked reason; Git and external activity checks run at acceptance.',
    parameters: toolObject({ sessionId }),
    outputSchema: inspection,
    annotations: { readOnlyHint: true },
    execute: (_id, params, signal) =>
      run(params.sessionId, signal, async (sessionId, remote, peers) => {
        const read = remote ? requestAction(peers, remote, { action: 'inspect', sessionId }, inspectionResponse) : completion.inspect(sessionId, signal);
        const result = await (signal ? raceSignal(read, signal) : read);
        return { ...result, workspacePath: qualifyPath(remote, result.workspacePath), task: result.task && { ...result.task, id: qualifyId(remote, result.task.id) } };
      }),
  });
  pi.registerTool({
    name: 'pimote_accept_completion',
    label: 'Accept completion',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Accept reviewed Done work and archive its session or entire task.',
    promptGuidelines: ['Before pimote_accept_completion, review the intended scope with pimote_inspect_completion.'],
    description:
      'Archives an idle Done session or all remaining Done sessions and removes the task checkout after safety checks. Changed work, connected participants and pending archives block acceptance. Returns sessionId, scope, archivedCount and taskId when applicable.',
    parameters: toolObject(acceptFields),
    outputSchema: accepted,
    annotations: { destructiveHint: true },
    execute: (_id, params, signal) =>
      run(params.sessionId, signal, async (sessionId, remote, peers) => {
        if (!remote) {
          return completion.accept({ ...params, sessionId }, signal);
        }
        const result = await requestAction(peers, remote, { action: 'accept', sessionId, scope: params.scope, reviewToken: params.reviewToken }, acceptedResponse);
        return { ...result, taskId: result.taskId && qualifyId(remote, result.taskId) };
      }),
  });
  pi.registerTool({
    name: 'pimote_unarchive_session',
    label: 'Unarchive session',
    exposure: 'direct',
    executionMode: 'sequential',
    promptSnippet: 'Restore a session to listings without opening or resuming it.',
    description: 'Clears a local session’s archive flag without linking a profile and returns sessionId, workspacePath and a changed flag. Archived tasks must be restored first.',
    parameters: toolObject({ sessionId }),
    outputSchema: unarchived,
    annotations: { destructiveHint: false, idempotentHint: true },
    execute: (_id, params, signal) =>
      run(params.sessionId, signal, (id, remote) => {
        if (remote) {
          throw new Error('Only local sessions can be unarchived.');
        }
        return completion.unarchive(id, signal);
      }),
  });
}
