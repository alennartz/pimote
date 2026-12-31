import { expect, it } from 'vitest';
import type { WorkItem } from '../../../shared/dist/index.js';
import { WorkQueue, nextReady } from './index.js';
import type { QueueSchedule, WorkSource } from './index.js';

it('keeps reviewable work until its source completes it, independently of other sources and users', async () => {
  const review: WorkItem<string> = { id: '42', revision: '1', since: 20, state: 'review', data: 'Review changes' };
  const request: WorkItem<string> = { id: '42', revision: 'a', since: 10, state: 'waiting', data: 'Approve release' };
  const sources: Array<WorkSource<string>> = [
    { key: 'changes', items: () => [review] },
    { key: 'releases', items: (user) => (user === 'Alice' ? [request] : []) },
  ];
  const preferences = new Map<string, Map<string, QueueSchedule>>();
  const queue = new WorkQueue(sources, {
    schedule: (user, source) => preferences.get(`${user}/${source}`) ?? new Map(),
    async lock(user, source, id, locked, dispatched) {
      preferences.set(`${user}/${source}`, new Map([[id, { locked, dispatched }]]));
    },
    changed() {},
  });

  await queue.lock('Alice', 'changes', '42', true);
  expect(await queue.dispatch('Alice', 'changes', '42')).toBe(false);
  expect(await queue.dispatch('Alice', 'releases', '42')).toBe(true);
  expect(queue.items('Alice')).toMatchObject([
    { data: 'Review changes', locked: true },
    { data: 'Approve release', locked: false },
  ]);
  expect(queue.items('Bob')).toMatchObject([{ data: 'Review changes', locked: false }]);

  review.state = 'completed';
  expect(queue.snapshot('Bob')).toMatchObject({ items: [], completed: [{ source: 'changes', id: '42', state: 'completed' }] });
  expect(nextReady(queue.items('Alice'), (item) => item.state)?.data).toBe('Approve release');
  request.state = 'completed';
  expect(queue.items('Alice')).toEqual([]);
  queue.dispose();
});
