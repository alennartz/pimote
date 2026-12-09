// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import AntigravityChat from './AntigravityChat.svelte';
import type { AntigravityServerFrame } from '@pimote/shared';

const sockets: Array<ChatSocket> = [];
class ChatSocket {
  static OPEN = 1;
  url: string;
  readyState = ChatSocket.OPEN;
  onmessage?: (event: { data: string }) => void;
  onclose?: (event: { reason: string }) => void;
  sent: Array<string> = [];
  constructor(url: string) {
    this.url = url;
    sockets.push(this);
  }
  receive(frame: AntigravityServerFrame) {
    this.onmessage?.({ data: JSON.stringify(frame) });
  }
  send(text: string) {
    this.sent.push(text);
  }
  close() {
    this.readyState = 3;
  }
}

const folder = '/w/space & #hash';
let component: ReturnType<typeof mount>;

beforeEach(() => {
  sockets.length = 0;
  vi.stubGlobal('WebSocket', ChatSocket);
  component = mount(AntigravityChat, { target: document.body, props: { folder } });
});
afterEach(async () => {
  await unmount(component);
  vi.unstubAllGlobals();
});

function button(label: string, within: ParentNode = document) {
  const result = [...within.querySelectorAll('button')].find((el) => el.textContent.trim() === label);
  if (!result) {
    throw new Error(`Button not found: ${label}`);
  }
  return result;
}

it('starts on request and receives successive text and tool updates within a turn', async () => {
  expect(sockets).toHaveLength(0);
  button('Start session').click();
  await tick();
  const [socket] = sockets;
  const url = new URL(socket.url);
  expect(url.pathname).toBe('/ws/antigravity');
  expect(url.searchParams.get('folder')).toBe(folder);
  const input = document.querySelector('textarea')!;
  expect(input.disabled).toBe(true);
  socket.receive({ type: 'ready', sessionId: 's1' });
  await tick();
  input.value = 'Read the docs';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  button('Send prompt').click();
  await tick();
  expect(socket.sent.map((data) => JSON.parse(data))).toEqual([{ type: 'prompt', text: 'Read the docs' }]);
  expect(input.disabled).toBe(true);

  socket.receive({ type: 'tool', id: 't1', title: 'pimote_docs', status: 'pending' });
  socket.receive({ type: 'text', text: 'First' });
  await tick();
  expect(document.body.textContent).toContain('First');
  expect(document.body.textContent).toContain('pimote_docs (pending)');
  socket.receive({ type: 'tool', id: 't1', status: 'completed' });
  socket.receive({ type: 'text', text: ' reply' });
  socket.receive({ type: 'done', reason: 'end_turn' });
  await tick();
  expect(document.body.textContent).toContain('First reply');
  expect(document.body.textContent).toContain('pimote_docs (completed)');
  expect(document.body.textContent).not.toContain('pending');
  expect(input.disabled).toBe(false);
  button('Stop session').click();
  await tick();
  expect(socket.readyState).toBe(3);
  expect(input.disabled).toBe(true);
});

it('asks before each permission and applies the answer only to the selected request', async () => {
  button('Start session').click();
  const [socket] = sockets;
  socket.receive({ type: 'ready', sessionId: 's1' });
  await tick();
  const input = document.querySelector('textarea')!;
  input.value = 'Read the docs';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  button('Send prompt').click();
  socket.receive({ type: 'permission', id: 'read', title: 'Read', details: 'Open README.md' });
  socket.receive({ type: 'permission', id: 'write', title: 'Write', details: 'Edit README.md' });
  await tick();
  const read = document.querySelector('section[aria-label="Permission for Read"]')!;
  const write = document.querySelector('section[aria-label="Permission for Write"]')!;
  expect(read.textContent).toContain('Open README.md');
  expect(write.textContent).toContain('Edit README.md');
  expect(socket.sent).toHaveLength(1);
  button('Deny', write).click();
  button('Allow once', read).click();
  await tick();
  expect(socket.sent.slice(1).map((data) => JSON.parse(data))).toEqual([
    { type: 'permission', id: 'write', allow: false },
    { type: 'permission', id: 'read', allow: true },
  ]);
  expect(document.body.textContent).not.toContain('Allow once');

  socket.receive({ type: 'permission', id: 'another', title: 'Read', details: 'Read another file' });
  socket.onclose?.({ reason: '' });
  await tick();
  expect(document.body.textContent).not.toContain('Read another file');
});

it('keeps a fatal error visible after the socket closes and requires an explicit restart', async () => {
  button('Start session').click();
  const [first] = sockets;
  first.receive({ type: 'error', message: 'Login required' });
  first.onclose?.({ reason: '' });
  await tick();
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Login required');
  expect(sockets).toHaveLength(1);
  button('Start session').click();
  sockets[1].onclose?.({ reason: 'Connection lost' });
  await tick();
  expect(document.querySelector('[role="status"]')?.textContent).toContain('Disconnected: Connection lost');
  expect(button('Start session').disabled).toBe(false);
});
