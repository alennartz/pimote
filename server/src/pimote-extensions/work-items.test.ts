import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { WorkItemEvent, WorkItemSourceClient } from '@pimote/sdk/pimote';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Backlog } from '../work-queue/backlog.js';
import { createPimoteExtensionHost } from './index.js';
import type { PimoteExtensionHost } from './index.js';

let extensionDirectory: string;
let backlog: Backlog;
let host: PimoteExtensionHost;
const clients = new Map<string, WorkItemSourceClient>();
const receive = vi.fn<(source: string, event: WorkItemEvent) => void | Promise<void>>();

function extension(id: string, after = '') {
  return `export default (context) => {
    const { clients, receive } = globalThis.__workItemTest;
    const source = {
      id: '${id}',
      start(client) { clients.set('${id}', client); },
      onEvent(event) { return receive('${id}', event); }
    };
    context.workItems.registerSource(source);
    ${after}
  };`;
}

async function start() {
  backlog = await Backlog.open(join(extensionDirectory, 'backlog.json'));
  host = createPimoteExtensionHost({ extensionDirectory, workItems: backlog });
  const registry = await host.start();
  await vi.waitFor(() => expect(clients.size).toBe(2));
  return registry;
}

async function stop() {
  await host.shutdown();
  clients.clear();
  await backlog.dispose();
}

beforeEach(async () => {
  extensionDirectory = await mkdtemp(join(tmpdir(), 'pimote-work-source-'));
  vi.stubGlobal('__workItemTest', { clients, receive });
  await writeFile(join(extensionDirectory, '01-tracker.ts'), extension('tracker', "source.id = 'other';"));
  await writeFile(join(extensionDirectory, '02-other.ts'), extension('other'));
});

afterEach(async () => {
  await stop();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  receive.mockReset();
  await rm(extensionDirectory, { recursive: true, force: true });
});

it('isolates failed registrations, scopes mutations by source and invalidates clients on reload', async () => {
  await writeFile(join(extensionDirectory, '03-duplicate.ts'), extension('staged', "context.workItems.registerSource({ id: 'tracker', start() {} });"));
  await writeFile(join(extensionDirectory, '04-local.ts'), extension('local'));
  const registry = await start();
  expect(registry.diagnostics).toHaveLength(2);
  expect(registry.workItemSources.map((source) => source.id)).toEqual(['tracker', 'other']);
  const tracker = clients.get('tracker')!;
  const other = clients.get('other')!;
  const fields = { externalId: '43', title: 'Fix it' };
  await tracker.upsert([fields]);
  await other.upsert([fields]);
  const [first, second] = backlog.list('private-name');
  expect(first.id).not.toBe(second.id);
  await expect(other.requestState(first.id, 'active')).rejects.toThrow();
  await expect(tracker.upsert([{ ...fields, url: 'javascript:alert(1)' }])).rejects.toThrow();
  await tracker.requestState('43', 'blocked');
  await tracker.requestPark('43', true);
  expect(backlog.get('private-name', second.id)).toMatchObject({ source: 'other', state: 'new' });
  await backlog.setQueued('private-name', first.id, true);
  await backlog.setLocked('private-name', first.id, true);
  await backlog.setTask(first.id, 'task');
  await backlog.setState(first.id, 'active');
  await vi.waitFor(() => expect(receive).toHaveBeenCalledTimes(5));
  const events = receive.mock.calls.map(([, e]) => e);
  expect(events).toMatchObject([
    { kind: 'state', origin: 'source', state: 'blocked' },
    { kind: 'park', origin: 'source', parked: true },
    { kind: 'queue', origin: 'pimote', queued: true },
    { kind: 'task', origin: 'pimote', taskId: 'task' },
    { kind: 'state', origin: 'pimote', state: 'active' },
  ]);
  expect(receive.mock.calls.every(([recipient, e]) => recipient === 'tracker' && e.externalId === '43' && e.id === first.id)).toBe(true);
  expect(JSON.stringify(events)).not.toContain('private-name');
  await host.reload();
  expect(tracker.signal.aborted).toBe(true);
  await expect(tracker.requestState('43', 'done')).rejects.toThrow();
  await expect(tracker.upsert([fields])).rejects.toThrow();
  await stop();
  await start();
  const refreshed = { ...fields, title: 'Updated', description: 'New notes', priority: 42, state: 'new', taskId: 'overwrite', members: [] };
  await clients.get('tracker')!.upsert([refreshed]);
  expect(backlog.list('private-name')).toHaveLength(2);
  expect(backlog.queued('private-name')).toMatchObject([
    {
      id: first.id,
      title: 'Updated',
      description: 'New notes',
      priority: 42,
      state: 'active',
      taskId: 'task',
      park: { kind: 'manual' },
      locked: true,
    },
  ]);
});

it('retries in order without blocking writes or other sources, replaying an unacknowledged event after restart', async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  await start();
  await clients.get('tracker')!.upsert([{ externalId: 'one', title: 'One' }]);
  await clients.get('other')!.upsert([{ externalId: 'two', title: 'Two' }]);
  const [one, two] = backlog.list('user');
  let attempts = 0;
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  receive.mockImplementation((source) => {
    if (source === 'tracker') {
      if (++attempts === 1) {
        throw new Error('Offline');
      }
      if (attempts === 2) {
        return held;
      }
    }
  });
  await backlog.setQueued('user', one.id, true);
  await backlog.setQueued('user', one.id, false);
  await backlog.setState(two.id, 'done');
  await vi.waitFor(() => expect(receive).toHaveBeenCalledWith('other', expect.objectContaining({ state: 'done' })));
  expect(backlog.queued('user')).toEqual([]);
  await vi.waitFor(() => expect(attempts).toBe(2), { timeout: 3500 });
  const sent = () => receive.mock.calls.filter(([source]) => source === 'tracker').map(([, event]) => event);
  expect(sent()[1]).toEqual(sent()[0]);
  await stop();
  release();
  await start();
  await vi.waitFor(() => expect(sent()).toHaveLength(4));
  expect(sent()[2]).toEqual(sent()[0]);
  expect(sent()[2]).toMatchObject({ queued: true });
  expect(sent()[3]).toMatchObject({ queued: false });
  expect(sent()[3].eventId).not.toBe(sent()[2].eventId);
});
