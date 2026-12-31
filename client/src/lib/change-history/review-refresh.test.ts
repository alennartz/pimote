import { describe, expect, it } from 'vitest';
import type { PimoteResponse } from '@pimote/shared';
import { ChangeHistoryReview } from './review.svelte.js';
import { fullHistory, history, transport } from './fixtures.test-support.js';

const target = { conversationId: 's', historyId: 'root' };
const source = history();
const original = { through: 18, digest: '1'.repeat(64) };
const next = { through: 19, digest: '2'.repeat(64) };
const appended = { ...source.points[0], id: next.through };
const append = { id: 'append', success: true, data: { appendedPoints: [appended], revision: next } };

describe('revision-aware change review', () => {
  it.each([{ initialRepoIds: undefined }, { initialRepoIds: ['b'] }, { initialRepoIds: [] }])(
    'loads timeline and the requested summary together for $initialRepoIds',
    async ({ initialRepoIds }) => {
      const wire = transport((command) => (command.type === 'get_change_history' ? fullHistory(command, source, original) : undefined));
      const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds });
      await review.setConnectionState(true);
      expect(wire.commands).toEqual([{ type: 'get_change_history', ...target, initialComparison: initialRepoIds ? { repoIds: initialRepoIds } : {} }]);
      expect(review.state.comparison?.repositories.map((repo) => repo.checkoutId)).toEqual(initialRepoIds ?? ['a', 'b']);
      expect(review.state.comparison?.to).toBe(review.state.projection?.latest?.id);
      review.dispose();
    },
  );

  it('uses the restored range instead of an initial summary that arrives later', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    const wire = transport((command) => (command.type === 'get_change_history' ? pending.promise : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    const loading = review.setConnectionState(true);
    review.restore({ ...review.capture(), repoIds: ['b'], mode: 'range', from: 13, to: 11, selectedFile: { repoId: 'b', fileKey: 'file-b' } });
    pending.resolve(fullHistory({ type: 'get_change_history', ...target, initialComparison: {} }, source, original));
    await loading;
    expect(wire.commands.filter((c) => c.type === 'compare_change_history')).toEqual([{ type: 'compare_change_history', ...target, repoIds: ['b'], from: 13, to: 11 }]);
    expect(review.state.patch).toMatchObject({ patch: expect.stringContaining('13>11:b:file-b') });
    review.dispose();
  });

  it('does not request an initial summary when a saved timeline position is already known', async () => {
    const wire = transport((command) => (command.type === 'get_change_history' ? fullHistory(command, source, original) : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    review.restore({ ...review.capture(), repoIds: ['b'], mode: 'seek', from: 11, to: 12 });
    await review.setConnectionState(true);
    expect(wire.commands[0]).toEqual({ type: 'get_change_history', ...target });
    expect(review.state.comparison?.to).toBe(12);
    review.dispose();
  });

  it('reuses a selected timeline patch across an append and requests the new summary only when opened', async () => {
    const wire = transport((command) => (command.type === 'get_change_history' ? (command.known ? append : fullHistory(command, source, original)) : undefined));
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.explore();
    await review.selectFile('b', 'file-b');
    const patch = review.state.patch;
    const before = wire.commands.length;
    await review.refresh();
    expect(wire.commands.slice(before)).toEqual([{ type: 'get_change_history', ...target, known: original }]);
    expect(review.state.projection?.latest?.id).toBe(19);
    expect(review.state.patch).toEqual(patch);
    await review.showSummary();
    expect(wire.commands.slice(before + 1)).toEqual([
      { type: 'compare_change_history', ...target, from: 10, to: 19, repoIds: ['a', 'b'] },
      { type: 'get_change_patch', ...target, from: 10, to: 19, repoId: 'b', fileKey: 'file-b' },
    ]);
    await review.explore();
    expect(review.state.patch).toEqual(patch);
    expect(wire.commands).toHaveLength(before + 3);
    review.dispose();
  });

  it.each(['late patch', 'late error'])('keeps the newer file choice during a refresh with a %s', async (result) => {
    const pending = Promise.withResolvers<PimoteResponse>();
    const requested = Promise.withResolvers<void>();
    const wire = transport((command) => {
      if (command.type === 'get_change_history') {
        return command.known ? append : fullHistory(command, source, original);
      }
      if (command.type === 'get_change_patch' && command.to === 19 && command.repoId === 'a') {
        requested.resolve();
        return pending.promise;
      }
      return undefined;
    });
    const review = new ChangeHistoryReview(wire.port, target);
    await review.setConnectionState(true);
    await review.selectFile('a', 'file-a');
    const refresh = review.refresh();
    await requested.promise;
    await review.selectFile('b', 'file-b');
    expect(review.state.patch).toMatchObject({ patch: expect.stringContaining('10>18:b:file-b') });
    pending.resolve(result === 'late patch' ? { id: 'old', success: true, data: { patch: { kind: 'text', patch: 'old' } } } : { id: 'old', success: false, error: 'stale' });
    await refresh;
    expect(review.state.selectedFile).toEqual({ repoId: 'b', fileKey: 'file-b' });
    expect(review.state.patch).toMatchObject({ patch: expect.stringContaining('10>19:b:file-b') });
    expect(review.state.error).toBeNull();
    review.dispose();
  });

  it('retries uncommitted suffix reads after a selected patch fails, without changing the visible view', async () => {
    const pending = Promise.withResolvers<PimoteResponse>();
    const requested = Promise.withResolvers<void>();
    let removed = false;
    const wire = transport((command) => {
      if (command.type === 'get_change_history') {
        return command.known ? append : fullHistory(command, source, original);
      }
      if (command.type === 'get_change_patch' && command.to === 19) {
        requested.resolve();
        return pending.promise;
      }
      if (command.type === 'compare_change_history' && command.to === 19 && removed) {
        return { id: 'gone', success: true, data: { comparison: { from: 10, to: 19, repositories: [{ kind: 'unavailable', checkoutId: 'b' }] } } };
      }
      return undefined;
    });
    const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds: ['b'] });
    await review.setConnectionState(true);
    await review.selectFile('b', 'file-b');
    const previous = review.state.patch;
    const refresh = review.refresh();
    await requested.promise;
    expect(review.state.comparison?.to).toBe(18);
    expect(review.state.revision).toEqual(original);
    expect(review.state.projection?.latest?.id).toBe(18);
    pending.resolve({ id: 'error', success: false, error: 'Could not read patch' });
    await refresh;
    expect(review.state.patch).toEqual(previous);
    expect(review.state.error).toBe('Could not read patch');
    expect(review.state.revision).toEqual(original);
    removed = true;
    await review.refresh();
    expect(review.state.projection?.latest?.id).toBe(19);
    expect(review.state.comparison?.repositories).toEqual([{ kind: 'unavailable', checkoutId: 'b' }]);
    expect(review.state.revision).toEqual(next);
    expect(review.state.selectedFile).toBeNull();
    expect(review.state.patch).toBeNull();
    review.dispose();
  });

  it('drops a removed checkout without reusing its comparison or patch on a full replacement', async () => {
    const wire = transport((command) =>
      command.type === 'get_change_history'
        ? fullHistory(command, command.known ? { ...source, scope: source.scope.filter((repo) => repo.id !== 'b') } : source, original)
        : undefined,
    );
    const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds: ['b'] });
    await review.setConnectionState(true);
    await review.selectFile('b', 'file-b');
    await review.refresh();
    expect(review.state.repoIds).toEqual([]);
    expect(review.state.comparison?.repositories).toEqual([]);
    expect(review.state.selectedFile).toBeNull();
    expect(review.state.patch).toBeNull();
    review.dispose();
  });

  it('retries unavailable comparisons even if the timeline has not changed', async () => {
    const wire = transport((command) => {
      if (command.type !== 'get_change_history') {
        return undefined;
      }
      if (command.known) {
        return { id: 'same', success: true, data: { appendedPoints: [], revision: original } };
      }
      return {
        id: 'busy',
        success: true,
        data: { history: source, revision: original, comparison: { from: 10, to: 18, repositories: [{ kind: 'unavailable', checkoutId: 'b' }] } },
      };
    });
    const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds: ['b'] });
    await review.setConnectionState(true);
    expect(review.state.comparison?.repositories[0]?.kind).toBe('unavailable');
    await review.refresh();
    expect(review.state.comparison?.repositories[0]?.kind).toBe('available');
    review.dispose();
  });

  it('discards old patches on full replacement and reconnect, and retries unavailable patches on an exact prefix', async () => {
    const replacement = { ...original, digest: '3'.repeat(64) };
    let epoch = 'before';
    const wire = transport((command) => {
      if (command.type === 'get_change_history') {
        if (epoch === 'before') {
          return fullHistory(command, source, original);
        }
        if (epoch === 'recovered') {
          return { id: 'stable', success: true, data: { appendedPoints: [], revision: replacement } };
        }
        return fullHistory(command, source, replacement);
      }
      if (command.type === 'get_change_patch') {
        return { id: 'p', success: true, data: { patch: epoch === 'lost' ? { kind: 'unavailable' } : { kind: 'text', patch: epoch } } };
      }
      return undefined;
    });
    const review = new ChangeHistoryReview(wire.port, { ...target, initialRepoIds: ['b'] });
    await review.setConnectionState(true);
    await review.selectFile('b', 'file-b');
    epoch = 'lost';
    await review.refresh();
    expect(review.state.patch).toEqual({ kind: 'unavailable' });
    epoch = 'recovered';
    await review.refresh();
    expect(review.state.patch).toEqual({ kind: 'text', patch: 'recovered' });
    epoch = 'reconnected';
    await review.setConnectionState(false);
    await review.setConnectionState(true);
    expect(wire.commands.findLast((c) => c.type === 'get_change_history')).not.toHaveProperty('known');
    expect(review.state.patch).toEqual({ kind: 'text', patch: 'reconnected' });
    review.dispose();
  });
});
