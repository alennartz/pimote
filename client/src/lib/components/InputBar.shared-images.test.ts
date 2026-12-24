// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import InputBar from './InputBar.svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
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
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  connection.ready = false;
});

it('keeps an older share off the current composer until a workspace session is chosen', async () => {
  sessionRegistry.addSession('current', '/work/current', 'current');
  sessionRegistry.addSession('chosen', '/work/chosen', 'chosen');
  sessionRegistry.switchTo('current');
  connection.ready = true;
  const target = render();
  queueSharedImages([image]);
  await tick();
  expect(images(target)).toEqual([]);

  sessionRegistry.switchTo('chosen');
  sessionRegistry.stageWorkspaceShare('chosen');
  await tick();
  expect(images(target)).toEqual([image]);

  sessionRegistry.switchTo('current');
  await tick();
  expect(images(target)).toEqual([]);
  await unmount(mounted.pop()!);
  sessionRegistry.switchTo('chosen');
  const reopened = render();
  await tick();
  expect(images(reopened)).toEqual([image]);
});

it('does not restore a removed image when the chosen composer remounts', async () => {
  sessionRegistry.addSession('chosen', '/work/chosen', 'chosen');
  sessionRegistry.switchTo('chosen');
  connection.ready = true;
  queueSharedImages([image]);
  sessionRegistry.stageWorkspaceShare('chosen');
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
