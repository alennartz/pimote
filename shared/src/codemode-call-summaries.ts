import type { PimoteCodemodeCall } from './protocol.js';

const MAX_PREVIEW_CHARS = 200;

function oneLine(text: string): string {
  const line = text.replaceAll(/\s+/g, ' ').trim();
  return line.length <= MAX_PREVIEW_CHARS ? line : `${line.slice(0, MAX_PREVIEW_CHARS - 1)}…`;
}

function primaryArgument(name: string, args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null) {
    return undefined;
  }
  if (name === 'bash' && 'command' in args && typeof args.command === 'string') {
    return args.command;
  }
  if ((name === 'read' || name === 'write' || name === 'edit') && 'path' in args && typeof args.path === 'string') {
    return args.path;
  }
  return undefined;
}

export function codemodeArgsPreview(name: string, args: unknown): string {
  return oneLine(primaryArgument(name, args) ?? JSON.stringify(args) ?? '');
}

function savedArgsPreview(name: string, args: string): string {
  if (name === 'bash' || name === 'read' || name === 'write' || name === 'edit') {
    try {
      return oneLine(primaryArgument(name, JSON.parse(args)) ?? args);
    } catch {
      // Pi's argument preview can end before the JSON ends.
    }
  }
  return oneLine(args);
}

function isCallList(value: unknown): value is { calls: ReadonlyArray<unknown> } {
  return typeof value === 'object' && value !== null && 'calls' in value && Array.isArray(value.calls);
}

/** Read only the summaries Pi writes on the parent codemode result. */
export function readCodemodeCallSummaries(details: unknown): Array<PimoteCodemodeCall> {
  const calls: Array<PimoteCodemodeCall> = [];
  if (!isCallList(details)) {
    return calls;
  }
  const ids = new Set<string>();
  for (const value of details.calls) {
    if (typeof value !== 'object' || value === null || !('id' in value) || typeof value.id !== 'string' || !('name' in value) || typeof value.name !== 'string') {
      continue;
    }
    const status = 'status' in value ? value.status : undefined;
    if (status !== 'running' && status !== 'ok' && status !== 'error' && status !== 'cancelled') {
      continue;
    }
    // Concurrent calls that never returned to the script can share Pi's provisional ID.
    let id = value.id;
    for (let suffix = 2; ids.has(id); suffix++) {
      id = `${value.id}#${suffix}`;
    }
    ids.add(id);
    const args = 'args' in value && typeof value.args === 'string' ? value.args : '';
    const call: PimoteCodemodeCall = { id, name: value.name, argsPreview: savedArgsPreview(value.name, args), status };
    if ('durationMs' in value && typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0) {
      call.durationMs = value.durationMs;
    }
    calls.push(call);
  }
  return calls;
}
