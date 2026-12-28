import { afterEach, expect, it, vi } from 'vitest';
import { DraftFiles } from './lib/draft-files.svelte.js';
import { dismissShare, restorePendingShare, stageShareInDraft } from './lib/stores/share-target.svelte.js';

vi.mock('workbox-core', () => ({ clientsClaim: () => undefined }));

class ShareFetchEvent extends Event {
  response?: Promise<Response>;

  constructor(readonly request: Request) {
    super('fetch');
  }

  waitUntil(_task: Promise<unknown>): void {}

  respondWith(response: Promise<Response>): void {
    this.response = response;
  }
}

afterEach(() => {
  dismissShare();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function startWorker(clients: Array<unknown>) {
  const worker = Object.assign(new EventTarget(), {
    navigator: { userAgent: 'Chrome' },
    skipWaiting: async () => undefined,
    registration: { getNotifications: async () => [] },
    clients: { matchAll: async () => clients },
  });
  vi.stubGlobal('self', worker);
  await import('./sw.js');
  return worker;
}

function share(worker: EventTarget, field = 'files') {
  const body = new FormData();
  body.append('title', 'Not a file');
  body.append(field, new File([Uint8Array.of(0, 127, 255)], 'pixel.png', { type: 'image/png' }));
  body.append(field, new File(['hello'], 'résumé 1.txt', { type: 'text/plain' }));
  body.append(field, new File(['world'], 'résumé 1.txt', { type: 'application/octet-stream' }));
  const event = new ShareFetchEvent(new Request('https://pimote.example/_share', { method: 'POST', body }));
  worker.dispatchEvent(event);
  return event.response!;
}

async function fileContents(files: Array<File>) {
  return Promise.all(files.map(async (file) => [file.name, file.type, new Uint8Array(await file.arrayBuffer())]));
}

const expectedFiles = [
  ['pixel.png', 'image/png', Uint8Array.of(0, 127, 255)],
  ['résumé 1.txt', 'text/plain', new TextEncoder().encode('hello')],
  ['résumé 1.txt', 'application/octet-stream', new TextEncoder().encode('world')],
];

it.each([false, true])('routes shares to the workspace tree with an existing window: %s', async (windowOpen) => {
  const existingWindow = { focused: true, postMessage: vi.fn(), focus: vi.fn() };
  const entries = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      put: async (key: string, response: Response) => entries.set(key, response),
      match: async (key: string) => entries.get(key),
      delete: async (key: string) => entries.delete(key),
    }),
  });
  const worker = await startWorker(windowOpen ? [existingWindow] : []);
  const shares = [await share(worker), await share(worker, 'images')];
  const ids = shares.map((response) => {
    expect(response.status).toBe(303);
    const url = new URL(response.headers.get('location')!);
    expect(url.pathname).toBe('/');
    const id = url.searchParams.get('share');
    expect(id).toBeTruthy();
    return id!;
  });
  expect(existingWindow.postMessage).not.toHaveBeenCalled();

  for (const id of ids) {
    await restorePendingShare(id);
  }
  const chosen = { draftFiles: new DraftFiles() };
  const other = { draftFiles: new DraftFiles() };
  stageShareInDraft(chosen);
  stageShareInDraft(other);
  expect(await fileContents(chosen.draftFiles.items.map((item) => item.file))).toEqual([...expectedFiles, ...expectedFiles]);
  expect(other.draftFiles.items).toEqual([]);
  expect(entries.size).toBe(0);
});
