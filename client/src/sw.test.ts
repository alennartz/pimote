import { afterEach, expect, it, vi } from 'vitest';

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

it.each([
  { focus: 'allowed', focusDenied: false },
  { focus: 'denied', focusDenied: true },
])('delivers a shared image without navigating when focus is $focus', async ({ focusDenied }) => {
  const messages: Array<unknown> = [];
  const client = {
    focused: false,
    postMessage: (message: unknown) => messages.push(message),
    focus: async () => {
      if (focusDenied) {
        throw new DOMException('Not allowed to focus a window.', 'InvalidAccessError');
      }
    },
  };
  const worker = Object.assign(new EventTarget(), {
    navigator: { userAgent: 'Chrome' },
    skipWaiting: async () => undefined,
    clients: { matchAll: async () => [client] },
  });
  vi.stubGlobal('self', worker);
  await import('./sw.js');

  const image = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j10sAAAAASUVORK5CYII=';
  const bytes = Uint8Array.from(atob(image), (character) => character.charCodeAt(0));
  const body = new FormData();
  body.append('images', new File([bytes], 'pixel.png', { type: 'image/png' }));
  const event = new ShareFetchEvent(new Request('https://pimote.example/_share', { method: 'POST', body }));
  worker.dispatchEvent(event);

  const response = await event.response;
  expect(response?.status).toBe(204);
  expect(response?.body).toBeNull();
  expect(messages).toContainEqual({ type: 'share_images', images: [`data:image/png;base64,${image}`] });
});
