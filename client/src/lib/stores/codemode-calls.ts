import { codemodeArgsPreview, readCodemodeCallSummaries } from '@pimote/shared';
import type { PimoteCodemodeCall, PimoteCodemodeExecution } from '@pimote/shared';
import { isObject } from '../wire-guards.js';

export function isCodemodeCall(value: unknown): value is PimoteCodemodeCall {
  return (
    isObject(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'argsPreview' in value &&
    typeof value.argsPreview === 'string' &&
    'status' in value &&
    (value.status === 'running' || value.status === 'ok' || value.status === 'error' || value.status === 'cancelled') &&
    (!('durationMs' in value) || value.durationMs === undefined || (typeof value.durationMs === 'number' && Number.isFinite(value.durationMs) && value.durationMs >= 0)) &&
    (!('details' in value) || value.details === undefined || isObject(value.details))
  );
}

export function isCodemodeExecutionArray(value: unknown): value is Array<PimoteCodemodeExecution> {
  return (
    Array.isArray(value) &&
    value.every(
      (execution) =>
        isObject(execution) &&
        'toolCallId' in execution &&
        typeof execution.toolCallId === 'string' &&
        'calls' in execution &&
        Array.isArray(execution.calls) &&
        execution.calls.every(isCodemodeCall),
    )
  );
}

export function upsertCodemodeCall(calls: ReadonlyArray<PimoteCodemodeCall>, call: PimoteCodemodeCall): ReadonlyArray<PimoteCodemodeCall> {
  const index = calls.findIndex((row) => row.id === call.id);
  return index === -1 ? [...calls, call] : calls.map((row, i) => (i === index ? call : row));
}

function sameProvisionalCall(saved: PimoteCodemodeCall, live: PimoteCodemodeCall): boolean {
  if (saved.name !== live.name || live.status === 'ok') {
    return false;
  }
  if (saved.argsPreview === live.argsPreview) {
    return true;
  }
  // Pi can truncate the saved JSON before the primary argument can be extracted.
  return saved.argsPreview.endsWith('...') && live.details !== undefined && codemodeArgsPreview('', live.details.args).startsWith(saved.argsPreview.slice(0, -3));
}

function cancelPending(call: PimoteCodemodeCall): PimoteCodemodeCall {
  return call.status === 'running' ? { ...call, status: 'cancelled' } : call;
}

/** Use final summaries to fill gaps without replacing live IDs or details. */
export function finishCodemodeCalls(toolCallId: string, calls: ReadonlyArray<PimoteCodemodeCall> = [], data?: unknown): ReadonlyArray<PimoteCodemodeCall> {
  const summaries = readCodemodeCallSummaries(data);
  const savedById = new Map(summaries.map((call) => [call.id, call]));
  const liveIds = new Set(calls.map((call) => call.id));
  const unmatched = new Set(calls.filter((call) => !savedById.has(call.id)));
  const provisionalId = `${toolCallId}/?`;
  const missing = summaries.filter((saved) => {
    if (liveIds.has(saved.id)) {
      return false;
    }
    if (saved.status === 'cancelled' && (saved.id === provisionalId || saved.id.startsWith(`${provisionalId}#`))) {
      const live = [...unmatched].find((call) => sameProvisionalCall(saved, call));
      if (live) {
        unmatched.delete(live);
        savedById.set(live.id, saved);
        return false;
      }
    }
    return true;
  });
  const updated = calls.map((call) => {
    const saved = savedById.get(call.id);
    const status = call.status === 'running' || saved?.status === 'cancelled' ? cancelPending(saved ?? call).status : call.status;
    const durationMs = call.durationMs ?? saved?.durationMs;
    const argsPreview = call.argsPreview || saved?.argsPreview || '';
    if (status === call.status && durationMs === call.durationMs && argsPreview === call.argsPreview) {
      return call;
    }
    const row = { ...call, status, argsPreview };
    if (durationMs !== undefined) {
      row.durationMs = durationMs;
    }
    return row;
  });
  return [...updated, ...missing.map(cancelPending)];
}
