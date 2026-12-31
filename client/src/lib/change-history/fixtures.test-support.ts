import type {
  ChangeHistoryCounts,
  ChangeHistoryData,
  ChangeHistoryDelta,
  ChangeHistoryRevision,
  CompareChangeHistoryResponseData,
  GetChangeHistoryCommand,
  PimoteCommand,
  PimoteEvent,
  PimoteResponse,
} from '@pimote/shared';
import type { ReviewTransport } from './review.svelte.js';

export function counts(files = 0): ChangeHistoryCounts {
  return { files, addedFiles: files, modifiedFiles: 0, deletedFiles: 0, renamedFiles: 0, addedLines: files, removedLines: 0, unknownLines: false, unknownContents: false };
}

function delta(checkoutId: string, files = 0, incomplete = false): ChangeHistoryDelta {
  return { kind: 'available', checkoutId, summary: counts(files), incomplete };
}

function anchor(entryId: string) {
  return { kind: 'available' as const, conversationId: 'child', entryId, branch: 'current' as const };
}

export function history(id = 'root'): ChangeHistoryData {
  return {
    id,
    baselineId: 10,
    scope: [
      { id: 'a', label: 'A' },
      { id: 'b', label: 'B' },
    ],
    points: [
      { id: 10, timestamp: '2026-01-01T00:00:00Z', anchor: { kind: 'none' }, availability: { a: 'available', b: 'available' }, deltas: {} },
      { id: 11, timestamp: '2026-01-01T00:01:00Z', anchor: anchor('one'), availability: { a: 'available', b: 'available' }, deltas: { a: delta('a', 1), b: delta('b') } },
      { id: 12, timestamp: '2026-01-01T00:02:00Z', anchor: anchor('two'), availability: { a: 'available', b: 'available' }, deltas: { a: delta('a'), b: delta('b', 1) } },
      { id: 13, timestamp: '2026-01-01T00:03:00Z', anchor: anchor('three'), availability: { a: 'available', b: 'available' }, deltas: { a: delta('a', 1), b: delta('b', 1) } },
      { id: 14, timestamp: '2026-01-01T00:04:00Z', anchor: anchor('revert'), availability: { a: 'available', b: 'available' }, deltas: { a: delta('a', 1), b: delta('b') } },
      { id: 15, timestamp: '2026-01-01T00:05:00Z', anchor: anchor('unchanged'), availability: { a: 'available', b: 'available' }, deltas: { a: delta('a'), b: delta('b') } },
      {
        id: 16,
        timestamp: '2026-01-01T00:06:00Z',
        anchor: anchor('gap'),
        availability: { a: 'unavailable', b: 'available' },
        deltas: { a: { kind: 'unavailable', checkoutId: 'a' }, b: delta('b') },
      },
      {
        id: 17,
        timestamp: '2026-01-01T00:07:00Z',
        anchor: anchor('after-gap'),
        availability: { a: 'available', b: 'available' },
        deltas: { a: delta('a', 1, true), b: delta('b') },
      },
      {
        id: 18,
        timestamp: '2026-01-01T00:08:00Z',
        anchor: anchor('latest'),
        availability: { a: 'unavailable', b: 'available' },
        deltas: { a: { kind: 'unavailable', checkoutId: 'a' }, b: delta('b') },
      },
    ],
  };
}

export function availableComparison(command: Extract<PimoteCommand, { type: 'compare_change_history' }>): PimoteResponse<CompareChangeHistoryResponseData> {
  return {
    id: 'comparison',
    success: true,
    data: {
      comparison: {
        from: command.from,
        to: command.to,
        repositories: command.repoIds.map((checkoutId) => ({
          kind: 'available',
          checkoutId,
          files: command.from === command.to ? [] : [{ key: `file-${checkoutId}`, path: `${checkoutId}.txt`, status: 'modified', content: 'text', added: 1, removed: 0 }],
          summary: counts(command.from === command.to ? 0 : 1),
          incomplete: false,
        })),
      },
    },
  };
}

export function fullHistory(command: GetChangeHistoryCommand, source: ChangeHistoryData, revision: ChangeHistoryRevision): PimoteResponse {
  const comparison = command.initialComparison
    ? availableComparison({
        type: 'compare_change_history',
        conversationId: command.conversationId,
        historyId: command.historyId,
        from: source.baselineId,
        to: revision.through,
        repoIds: command.initialComparison.repoIds ?? source.scope.map((repo) => repo.id),
      }).data?.comparison
    : undefined;
  return { id: 'history', success: true, data: { history: source, revision, comparison } };
}

export function transport(overrides: (command: PimoteCommand) => PimoteResponse | Promise<PimoteResponse> | undefined = () => undefined) {
  const commands: Array<PimoteCommand> = [];
  const listeners = new Set<(event: PimoteEvent) => void>();
  const port: ReviewTransport = {
    async send(command) {
      commands.push(command);
      const response = overrides(command);
      if (response !== undefined) {
        return response;
      }
      if (command.type === 'get_change_history') {
        return { id: 'history', success: true, data: { history: history(command.historyId) } };
      }
      if (command.type === 'compare_change_history') {
        return availableComparison(command);
      }
      if (command.type === 'get_change_patch') {
        return {
          id: 'patch',
          success: true,
          data: { patch: { kind: 'text', patch: `@@ -0,0 +1 @@\n+${command.historyId}:${command.from}>${command.to}:${command.repoId}:${command.fileKey}\n` } },
        };
      }
      return { id: 'unexpected', success: false, error: 'Unexpected command' };
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    port,
    commands,
    emit: (event: PimoteEvent) => {
      for (const listener of listeners) {
        listener(event);
      }
    },
  };
}
