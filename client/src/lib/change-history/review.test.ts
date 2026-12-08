import { describe, expect, it, vi } from 'vitest';
import type { PimoteResponse } from '@pimote/shared';
import { ChangeHistoryReview } from './review.svelte.js';
import { availableComparison, history, transport } from './fixtures.test-support.js';
import { reviewHref, repoIdsFromSearchParams } from './route.js';

const target = { sessionId: 'session', historyId: 'root' };

describe('observer-local change review', () => {
  it('starts with every checkout and the baseline-to-raw-latest comparison', async () => {
    const wire = transport();
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);

    expect(review.state.repoIds).toEqual(['a', 'b']);
    expect([review.state.from, review.state.to]).toEqual([10, 18]);
    expect(review.state.comparison?.repositories.map((repo) => repo.checkoutId)).toEqual(['a', 'b']);
    expect(wire.commands.every((command) => ['get_change_history', 'compare_change_history', 'get_change_patch'].includes(command.type))).toBe(true);
    review.dispose();
  });

  it('applies a child member filter once and keeps an empty filter valid', async () => {
    const wire = transport();
    const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds: ['b'] });
    await review.setConnectionState(true);
    expect(review.state.repoIds).toEqual(['b']);
    expect(review.state.projection?.stops.map(({ point }) => point.id)).toEqual([12, 13]);

    await review.setRepositories([]);
    expect(review.state.repoIds).toEqual([]);
    expect(review.state.comparison?.repositories).toEqual([]);
    await review.refresh();
    expect(review.state.repoIds).toEqual([]);
    review.dispose();
  });

  it('pins exact endpoints across filter and refresh, including reverse and zero-length ranges', async () => {
    const wire = transport();
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.explore();
    await review.seek(14);
    expect([review.state.from, review.state.to]).toEqual([13, 14]);
    await review.pinRange();
    expect([review.state.from, review.state.to]).toEqual([14, 14]);
    await review.seek(11);
    await review.setRepositories(['b']);
    await review.refresh();
    expect([review.state.from, review.state.to]).toEqual([14, 11]);
    await review.startAtBaseline();
    expect([review.state.from, review.state.to]).toEqual([10, 11]);
    await review.endAtLatest();
    expect([review.state.from, review.state.to]).toEqual([10, 18]);
    expect(review.state.history?.points.find((point) => point.id === review.state.to)?.anchor).toMatchObject({ entryId: 'latest' });
    review.dispose();
  });

  it('keeps two observers of the same history independent', async () => {
    const wire = transport();
    const first = new ChangeHistoryReview(wire.port, target);
    const second = new ChangeHistoryReview(wire.port, target);
    await Promise.all([first.setConnectionState(true), second.setConnectionState(true)]);
    await first.setRepositories(['a']);
    await second.explore();
    await second.seek(13);
    await second.pinRange();

    expect(first.state.repoIds).toEqual(['a']);
    expect(first.state.mode).toBe('summary');
    expect(second.state.repoIds).toEqual(['a', 'b']);
    expect([second.state.from, second.state.to]).toEqual([13, 13]);
    first.dispose();
    second.dispose();
  });

  it('requests patches only for selected files and keeps reverse directions separate', async () => {
    const wire = transport();
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    expect(wire.commands.some((command) => command.type === 'get_change_patch')).toBe(false);
    await review.selectFile('a', 'file-a');
    expect(review.state.patch).toEqual({ kind: 'text', patch: 'root:10>18:a:file-a' });
    await review.explore();
    await review.seek(13);
    await review.pinRange();
    await review.seek(11);
    await review.selectFile('a', 'file-a');
    expect(review.state.patch).toEqual({ kind: 'text', patch: 'root:13>11:a:file-a' });
    review.dispose();
  });

  it('loads patches for independently expanded files and drops collapsed files', async () => {
    const wire = transport();
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.expandFile('a', 'file-a');
    await review.expandFile('b', 'file-b');
    expect(review.state.expandedPatches.map(({ repoId, patch }) => [repoId, patch])).toEqual([
      ['a', { kind: 'text', patch: 'root:10>18:a:file-a' }],
      ['b', { kind: 'text', patch: 'root:10>18:b:file-b' }],
    ]);
    review.collapseFile('a', 'file-a');
    expect(review.state.expandedPatches.map(({ repoId }) => repoId)).toEqual(['b']);
    review.dispose();
  });

  it('ignores a delayed patch after selecting another file', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'get_change_patch' && command.repoId === 'a' ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    const pending = review.selectFile('a', 'file-a');
    await review.selectFile('b', 'file-b');
    slow.resolve({ id: 'old', success: true, data: { patch: { kind: 'text', patch: 'old' } } });
    await pending;

    expect(review.state.selectedFile).toEqual({ repoId: 'b', fileKey: 'file-b' });
    expect(review.state.patch).toEqual({ kind: 'text', patch: 'root:10>18:b:file-b' });
    review.dispose();
  });

  it('ignores a failed patch after its checkout leaves the filter', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    void slow.promise.catch(() => {});
    const wire = transport((command) => (command.type === 'get_change_patch' ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    const pending = review.selectFile('a', 'file-a');
    await review.setRepositories(['b']);
    slow.reject(new Error('old patch failed'));
    await pending;

    expect(review.state.repoIds).toEqual(['b']);
    expect(review.state.patch).toBeNull();
    expect(review.state.error).toBeNull();
    review.dispose();
  });

  it('ignores an older comparison after the filter changes', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'compare_change_history' && command.repoIds.length === 2 ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    const loading = review.setConnectionState(true);
    await Promise.resolve();
    await Promise.resolve();
    await review.setRepositories(['b']);
    slow.resolve(availableComparison({ type: 'compare_change_history', ...target, from: 10, to: 18, repoIds: ['a', 'b'] }));
    await loading;

    expect(review.state.repoIds).toEqual(['b']);
    expect(review.state.comparison?.repositories.map((repo) => repo.checkoutId)).toEqual(['b']);
    review.dispose();
  });

  it('ignores a stale history after switching root and outside-checkout history', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'get_change_history' && command.historyId === 'root' ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    const loading = review.setConnectionState(true);
    await review.setTarget({ sessionId: 'other-session', historyId: 'outside' });
    slow.resolve({ id: 'old', success: true, data: { history: history('root') } });
    await loading;

    expect(review.state.sessionId).toBe('other-session');
    expect(review.state.history?.id).toBe('outside');
    expect(review.state.comparison?.from).toBe(10);
    review.dispose();
  });

  it('separates outside histories even when endpoint and file IDs match', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'get_change_patch' && command.historyId === 'root' ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    const pending = review.selectFile('a', 'file-a');
    await review.setTarget({ sessionId: 'session', historyId: 'outside' });
    await review.selectFile('a', 'file-a');
    slow.resolve({ id: 'old', success: true, data: { patch: { kind: 'text', patch: 'wrong history' } } });
    await pending;

    expect(review.state.patch).toEqual({ kind: 'text', patch: 'outside:10>18:a:file-a' });
    review.dispose();
  });

  it('ignores a delayed comparison after the endpoint changes', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'compare_change_history' && command.to === 18 ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    const loading = review.setConnectionState(true);
    await Promise.resolve();
    await Promise.resolve();
    await review.explore();
    slow.resolve(availableComparison({ type: 'compare_change_history', ...target, from: 10, to: 18, repoIds: ['a', 'b'] }));
    await loading;

    expect([review.state.from, review.state.to]).toEqual([10, 11]);
    expect([review.state.comparison?.from, review.state.comparison?.to]).toEqual([10, 11]);
    review.dispose();
  });

  it('does not apply an in-flight history after disposal', async () => {
    const slow = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'get_change_history' ? slow.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    const loading = review.setConnectionState(true);
    review.dispose();
    slow.resolve({ id: 'old', success: true, data: { history: history() } });
    await loading;

    expect(review.state.history).toBeNull();
    expect(wire.commands.some((command) => command.type === 'get_change_history')).toBe(true);
  });

  it('uses an unchanged latest point and its own anchor as the range end', async () => {
    const source = history();
    const wire = transport((command) =>
      command.type === 'get_change_history' ? { id: 'h', success: true, data: { history: { ...source, points: source.points.slice(0, 6) } } } : undefined,
    );
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.explore();
    await review.pinRange();
    await review.endAtLatest();

    expect(review.state.to).toBe(15);
    expect(review.state.projection?.stops.at(-1)?.point.id).toBe(14);
    expect(review.state.history?.points.find((point) => point.id === review.state.to)?.anchor).toMatchObject({ entryId: 'unchanged' });
    review.dispose();
  });

  it('reports an unrecorded history without presenting an empty comparison', async () => {
    const wire = transport((command) => (command.type === 'get_change_history' ? { id: 'missing', success: false, error: 'Unknown history' } : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);

    expect(review.state.error).toBe('Unknown history');
    expect(review.state.comparison).toBeNull();
    review.dispose();
  });

  it('reloads only the matching history on events and reloads after reconnect', async () => {
    let revision = 0;
    const wire = transport((command) => {
      if (command.type !== 'get_change_history') {
        return undefined;
      }
      revision += 1;
      const source = history(command.historyId);
      return { id: 'history', success: true, data: { history: { ...source, points: source.points.map((point) => ({ ...point, timestamp: String(revision) })) } } };
    });
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    wire.emit({ type: 'change_history_changed', sessionId: 'session', historyId: 'outside' });
    expect(review.state.history?.points[0]?.timestamp).toBe('1');
    wire.emit({ type: 'change_history_changed', sessionId: 'session', historyId: 'root' });
    await vi.waitFor(() => expect(review.state.history?.points[0]?.timestamp).toBe('2'));
    await review.setConnectionState(false);
    await review.setConnectionState(true);
    expect(review.state.history?.points[0]?.timestamp).toBe('3');
    review.dispose();
  });

  it('distinguishes unavailable comparisons and omitted patches from empty results', async () => {
    const wire = transport((command) => {
      if (command.type === 'compare_change_history') {
        return {
          id: 'c',
          success: true,
          data: {
            comparison: {
              from: command.from,
              to: command.to,
              repositories: [
                { kind: 'unavailable', checkoutId: 'a' },
                {
                  kind: 'available',
                  checkoutId: 'b',
                  files: [{ key: 'file-b', path: 'large', status: 'modified', content: 'omitted', added: null, removed: null }],
                  summary: {
                    files: 1,
                    addedFiles: 0,
                    modifiedFiles: 1,
                    deletedFiles: 0,
                    renamedFiles: 0,
                    addedLines: 0,
                    removedLines: 0,
                    unknownLines: true,
                    unknownContents: true,
                  },
                  incomplete: true,
                },
              ],
            },
          },
        };
      }
      if (command.type === 'get_change_patch') {
        return { id: 'p', success: true, data: { patch: { kind: 'omitted' } } };
      }
      return undefined;
    });
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.selectFile('b', 'file-b');

    expect(review.state.comparison?.repositories[0]).toEqual({ kind: 'unavailable', checkoutId: 'a' });
    expect(review.state.comparison?.repositories[1]).toMatchObject({ summary: { unknownLines: true, unknownContents: true }, incomplete: true });
    expect(review.state.patch).toEqual({ kind: 'omitted' });
    review.dispose();
  });
});

describe('change history links', () => {
  it('preserves encoded root, history and initial repository IDs', () => {
    const href = reviewHref('session /?', 'history /?', ['a/a', 'b ?']);
    const url = new URL(href, 'https://example.test');
    expect(url.pathname).toBe('/change-history/session%20%2F%3F/history%20%2F%3F');
    expect(repoIdsFromSearchParams(url.searchParams)).toEqual(['a/a', 'b ?']);
  });

  it('distinguishes the default all-repository filter from an empty initial filter', () => {
    const all = new URL(reviewHref('session', 'history'), 'https://example.test');
    const empty = new URL(reviewHref('session', 'history', []), 'https://example.test');
    expect(repoIdsFromSearchParams(all.searchParams)).toBeUndefined();
    expect(repoIdsFromSearchParams(empty.searchParams)).toEqual([]);
  });
});
