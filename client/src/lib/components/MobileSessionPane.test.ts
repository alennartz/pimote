// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { SubagentNodeSnapshot } from '@pimote/shared';
import MobileSessionPaneHost from '../../test/MobileSessionPaneHost.svelte';
import { downloadUi } from '$lib/stores/download-ui.svelte.js';
import { panelStore } from '$lib/stores/panel-store.svelte.js';
import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
import { updateStore } from '$lib/stores/update.svelte.js';

const node: SubagentNodeSnapshot = {
  path: ['worker'],
  incarnation: 'inc-1',
  sessionId: 'child',
  state: 'idle',
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
  channels: [],
  waitingFor: [],
  hasSubgroup: false,
  held: false,
};

let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  panelStore.reset();
  panelStore.setContainerWidth(390);
  panelStore.closePanel();
  sessionRegistry.addSession('root', '/workspace/root', 'root');
  sessionRegistry.addSession('other', '/workspace/other', 'other');
  sessionRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  vi.restoreAllMocks();
  sessionRegistry.clearSubagentRoot('root');
  sessionRegistry.clearSubagentRoot('other');
  sessionRegistry.sessions = {};
  sessionRegistry.viewedSessionId = null;
  downloadUi.clearSession('root');
  downloadUi.clearSession('other');
  panelStore.reset();
  panelStore.setContainerWidth(1000);
  document.body.replaceChildren();
});

async function render(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(MobileSessionPaneHost, { target });
  await tick();
  return target;
}

function hasMarker(target: HTMLElement): boolean {
  const button = target.querySelector<HTMLButtonElement>('button[aria-label="Session"]');
  expect(button).not.toBeNull();
  return button!.querySelector('span[aria-hidden="true"]') !== null;
}

function setSubagents(sessionId: string, sequence: number, nodes: Array<SubagentNodeSnapshot>): void {
  sessionRegistry.handleEvent({ type: 'subagent_snapshot', sessionId, sequence, ready: true, nodes });
}

function setPanels(sessionId: string, present: boolean): void {
  sessionRegistry.handleEvent({
    type: 'panel_update',
    sessionId,
    cards: present ? [{ id: 'report', header: { title: 'Report' } }] : [],
  });
}

it('keeps the desktop pane open when a viewport resize unmounts the mobile drawer', async () => {
  const target = await render();
  target.querySelector<HTMLButtonElement>('button[aria-label="Session"]')!.click();
  await tick();
  expect(document.body.querySelector('[role="dialog"]')).not.toBeNull();

  panelStore.setContainerWidth(1440);
  await tick();

  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(panelStore.open).toBe(true);
});

describe('mobile Session pane marker', () => {
  it('shows and clears the marker as subagents appear and disappear', async () => {
    const target = await render();
    expect(hasMarker(target)).toBe(false);

    setSubagents('root', 1, [node]);
    await tick();
    expect(hasMarker(target)).toBe(true);

    setSubagents('root', 2, []);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('shows and clears the marker as panels appear and disappear', async () => {
    const target = await render();
    expect(hasMarker(target)).toBe(false);

    setPanels('root', true);
    await tick();
    expect(hasMarker(target)).toBe(true);

    setPanels('root', false);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('follows the viewed root and keeps the marker until all its sources are gone', async () => {
    const target = await render();
    setSubagents('other', 1, [node]);
    setPanels('other', true);
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.switchTo('other');
    await tick();
    expect(hasMarker(target)).toBe(true);

    setSubagents('other', 2, []);
    await tick();
    expect(hasMarker(target)).toBe(true);

    sessionRegistry.switchTo('root');
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.switchTo('other');
    setPanels('other', false);
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('keeps the root marker when a child conversation is selected', async () => {
    setSubagents('root', 1, [node]);
    sessionRegistry.handleEvent({
      type: 'subagent_view_snapshot',
      sessionId: 'root',
      childSessionId: 'child',
      path: ['worker'],
      incarnation: 'inc-1',
      viewCursor: 1,
      state: {
        sessionId: 'child',
        sessionFile: undefined,
        model: null,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        isStreaming: false,
        isCompacting: false,
        autoCompactionEnabled: true,
        messageCount: 0,
      },
      messages: [],
    });
    const target = await render();
    sessionRegistry.selectSubagentView('root', ['worker']);
    await tick();
    expect(hasMarker(target)).toBe(true);
  });

  it('continues to show the marker for viewed-session downloads', async () => {
    const target = await render();
    const download = { id: 'file', filename: 'report.pdf', sizeBytes: 1, href: '/d/file' };
    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'other', cause: 'restored', downloads: [download] });
    await tick();
    expect(hasMarker(target)).toBe(false);

    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'root', cause: 'restored', downloads: [download] });
    await tick();
    expect(hasMarker(target)).toBe(true);

    sessionRegistry.handleEvent({ type: 'download_update', sessionId: 'root', cause: 'consumed', downloads: [] });
    await tick();
    expect(hasMarker(target)).toBe(false);
  });

  it('continues to show the marker when an update is available', async () => {
    vi.spyOn(updateStore, 'showMarker', 'get').mockReturnValue(true);
    const target = await render();
    expect(hasMarker(target)).toBe(true);
  });
});
