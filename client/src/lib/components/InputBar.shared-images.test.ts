// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import InputBar from './InputBar.svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { dismissShare, queueSharedImages } from '#lib/stores/share-target.svelte.js';

const mounted: Array<ReturnType<typeof mount>> = [];
const image = 'data:image/png;base64,AQIDBA==';

function render() {
  const target = document.createElement('div');
  document.body.append(target);
  mounted.push(mount(InputBar, { target }));
  return target;
}

function images(target: HTMLElement) {
  return Array.from(target.querySelectorAll('img[alt="Staged"]'), (element) => element.getAttribute('src'));
}

afterEach(async () => {
  for (const component of mounted.splice(0)) {
    await unmount(component);
  }
  document.body.replaceChildren();
  vi.restoreAllMocks();
  dismissShare();
  conversationRegistry.conversations = {};
  conversationRegistry.viewedConversationId = null;
  connection.ready = false;
});

it('keeps an older share off the current composer until a workspace conversation is chosen', async () => {
  conversationRegistry.addConversation('current', '/work/current', 'current');
  conversationRegistry.addConversation('chosen', '/work/chosen', 'chosen');
  conversationRegistry.switchTo('current');
  connection.ready = true;
  const target = render();
  queueSharedImages([image]);
  await tick();
  expect(images(target)).toEqual([]);

  conversationRegistry.switchTo('chosen');
  conversationRegistry.stageWorkspaceShare('chosen');
  await tick();
  expect(images(target)).toEqual([image]);

  conversationRegistry.switchTo('current');
  await tick();
  expect(images(target)).toEqual([]);
  await unmount(mounted.pop()!);
  conversationRegistry.switchTo('chosen');
  const reopened = render();
  await tick();
  expect(images(reopened)).toEqual([image]);
});

it('does not restore a removed image when the chosen composer remounts', async () => {
  conversationRegistry.addConversation('chosen', '/work/chosen', 'chosen');
  conversationRegistry.switchTo('chosen');
  connection.ready = true;
  queueSharedImages([image]);
  conversationRegistry.stageWorkspaceShare('chosen');
  const target = render();
  await tick();
  target.querySelector<HTMLButtonElement>('button[title="Remove image"]')!.click();
  await tick();
  expect(images(target)).toEqual([]);

  await unmount(mounted.pop()!);
  const reopened = render();
  await tick();
  expect(images(reopened)).toEqual([]);
});
