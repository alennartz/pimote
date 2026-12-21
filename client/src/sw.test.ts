import { afterEach, expect, it, vi } from 'vitest';
import { consumeSharedFiles, restorePendingShare } from './lib/stores/input-bar.svelte.js';

vi.mock('workbox-core', () => ({ clientsClaim: () => undefined }));

class ShareFetchEvent extends Event {
  response?: Promise<Response>;

  constructor(readonly request: Request) {
    super('fetch');
  }

  respondWith(response: Promise<Response>): void {
    this.response = response;
  }
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function startWorker(clients: Array<unknown>) {
  const worker = Object.assign(new EventTarget(), {
    navigator: { userAgent: 'Chrome' },
    skipWaiting: async () => undefined,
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

it.each([
  { focus: 'allowed', focusDenied: false, field: 'files' },
  { focus: 'denied', focusDenied: true, field: 'images' },
])('delivers shared files without navigating when focus is $focus', async ({ focusDenied, field }) => {
  const postMessage = vi.fn<(message: { type: string; files: Array<File> }) => void>();
  const worker = await startWorker([
    {
      focused: false,
      postMessage,
      focus: async () => {
        if (focusDenied) {
          throw new DOMException('Not allowed to focus a window.', 'InvalidAccessError');
        }
      },
    },
  ]);

  const response = await share(worker, field);
  expect(response.status).toBe(204);
  expect(response.body).toBeNull();
  expect(postMessage).toHaveBeenCalledOnce();
  const [message] = postMessage.mock.calls[0];
  expect(message.type).toBe('share_files');
  expect(await fileContents(message.files)).toEqual(expectedFiles);
});

it('keeps consecutive cold-start shares until a composer consumes them once', async () => {
  const entries = new Map<string, Response>();
  vi.stubGlobal('caches', {
    open: async () => ({
      put: async (key: string, response: Response) => entries.set(key, response),
      match: async (key: string) => entries.get(key),
      delete: async (key: string) => entries.delete(key),
    }),
  });
  const worker = await startWorker([]);
  const shares = [await share(worker), await share(worker)];
  for (const response of shares) {
    expect(response.status).toBe(303);
    const url = new URL(response.headers.get('location')!);
    await restorePendingShare(url.searchParams.get('share')!);
  }

  expect(await fileContents(consumeSharedFiles())).toEqual([...expectedFiles, ...expectedFiles]);
  expect(consumeSharedFiles()).toEqual([]);
  expect(entries.size).toBe(0);
});
