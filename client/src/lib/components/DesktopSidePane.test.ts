// @vitest-environment jsdom
import { mount, tick, unmount, createRawSnippet } from 'svelte';
import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import DesktopSidePane from './DesktopSidePane.svelte';
import PaneToggle from './PaneToggle.svelte';

const mounted = new Set<ReturnType<typeof mount>>();

function setupPane(side: 'left' | 'right' = 'right') {
  desktopPanes.containerWidth = 1280;
  desktopPanes.leftWidth = 320;
  desktopPanes.rightWidth = 344;
  conversationRegistry.addConversation('panes', '/w', 'test');
  conversationRegistry.switchTo('panes');
  conversationRegistry.handleEvent({
    type: 'subagent_snapshot',
    conversationId: 'panes',
    ready: true,
    sequence: 1,
    nodes: [
      {
        path: ['worker'],
        incarnation: '1',
        conversationId: 'child',
        state: 'idle',
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 },
        channels: [],
        waitingFor: [],
        hasSubgroup: false,
        held: false,
      },
    ],
  });
  if (side === 'right') {
    desktopPanes.toggleRight();
  } else {
    desktopPanes.showLeft();
  }
  const children = createRawSnippet(() => ({ render: () => '<div>Panels</div>' }));

  function open() {
    const component = mount(DesktopSidePane, {
      target: document.body,
      props: {
        side,
        get width() {
          return desktopPanes.widths[side];
        },
        get maxWidth() {
          return desktopPanes.widths[side === 'left' ? 'leftMax' : 'rightMax'];
        },
        onresize(width: number) {
          if (side === 'left') {
            desktopPanes.leftWidth = width;
          } else {
            desktopPanes.rightWidth = width;
          }
        },
        children,
      },
    });
    mounted.add(component);
    const separator = document.querySelector<HTMLElement>('[role="separator"]')!;
    return {
      separator,
      async close() {
        await unmount(component);
        mounted.delete(component);
      },
    };
  }

  return { open };
}

function paneWidth(separator: HTMLElement): number {
  const controlledPane = document.getElementById(separator.getAttribute('aria-controls')!);
  const width = Number(separator.getAttribute('aria-valuenow'));
  expect(Number.parseFloat(getComputedStyle(controlledPane!).width)).toBe(width);
  return width;
}

async function press(separator: HTMLElement, key: string): Promise<void> {
  separator.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
  await tick();
}

async function pointer(separator: HTMLElement, type: string, clientX: number, pointerId = 1): Promise<void> {
  separator.dispatchEvent(new PointerEvent(type, { clientX, pointerId, isPrimary: true, bubbles: true, cancelable: true }));
  await tick();
}

afterEach(async () => {
  for (const component of mounted) {
    await unmount(component);
  }
  mounted.clear();
  if (desktopPanes.rightOpen) {
    desktopPanes.toggleRight();
  }
  conversationRegistry.removeConversation('panes');
  desktopPanes.leftExpanded = false;
});

describe('DesktopSidePane', () => {
  it('starts collapsed and keeps the same navigation choice across Home, conversations and Live overview', async () => {
    conversationRegistry.addConversation('panes', '/w', 'test');
    conversationRegistry.goHome();
    mounted.add(mount(PaneToggle, { target: document.body }));
    const toggle = document.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(toggle.getAttribute('aria-expanded')).toBe('false');

    toggle.click();
    conversationRegistry.switchTo('panes');
    await tick();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    conversationRegistry.goIdle();
    await tick();
    expect(toggle.getAttribute('aria-expanded')).toBe('true');

    toggle.click();
    conversationRegistry.goHome();
    await tick();
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
  });

  it('restores the last explicit navigation choice after a reload', async () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    });
    async function reload() {
      vi.resetModules();
      return (await import('#lib/desktop-panes.svelte.js')).desktopPanes;
    }

    try {
      desktopPanes.toggleLeft();
      const restored = await reload();
      expect(restored.leftOpen).toBe(true);
      restored.toggleLeft();
      restored.showLeft();
      expect((await reload()).leftOpen).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('exposes a focusable vertical separator that widens and narrows the pane', async () => {
    const { separator } = setupPane().open();
    expect(separator.tabIndex).toBe(0);
    expect(separator.getAttribute('aria-orientation')).toBe('vertical');
    separator.focus();
    expect(document.activeElement).toBe(separator);

    const initialWidth = paneWidth(separator);
    await press(separator, 'ArrowLeft');
    expect(paneWidth(separator)).toBeGreaterThan(initialWidth);
    await press(separator, 'ArrowRight');
    expect(paneWidth(separator)).toBe(initialWidth);
  });

  it('follows the active pointer horizontally and stops after release or cancellation', async () => {
    const { separator } = setupPane().open();
    Object.defineProperty(separator, 'setPointerCapture', { value: () => {} });
    const initialWidth = paneWidth(separator);

    await pointer(separator, 'pointerdown', 940);
    await pointer(separator, 'pointermove', 900, 2);
    expect(paneWidth(separator)).toBe(initialWidth);
    await pointer(separator, 'pointermove', 890);
    expect(paneWidth(separator)).toBe(initialWidth + 50);
    await pointer(separator, 'pointerup', 900);
    expect(paneWidth(separator)).toBe(initialWidth + 40);
    await pointer(separator, 'pointermove', 920);
    expect(paneWidth(separator)).toBe(initialWidth + 40);

    await pointer(separator, 'pointerdown', 900);
    await pointer(separator, 'pointercancel', 900);
    await pointer(separator, 'pointermove', 880);
    expect(paneWidth(separator)).toBe(initialWidth + 40);
  });

  it('drags the left edge in the opposite direction and protects chat when both panes are open', async () => {
    const { separator } = setupPane('left').open();
    Object.defineProperty(separator, 'setPointerCapture', { value: () => {} });
    const initial = paneWidth(separator);
    await pointer(separator, 'pointerdown', initial);
    await pointer(separator, 'pointerup', initial + 45);
    expect(paneWidth(separator)).toBe(initial + 45);
    await press(separator, 'ArrowLeft');
    expect(paneWidth(separator)).toBeLessThan(initial + 45);

    desktopPanes.toggleRight();
    desktopPanes.containerWidth = 1050;
    await tick();
    await press(separator, 'End');
    expect(1050 - paneWidth(separator) - desktopPanes.widths.right).toBeGreaterThanOrEqual(448);
    desktopPanes.containerWidth = 900;
    expect(desktopPanes.leftOpen).toBe(false);
    desktopPanes.showLeft();
    expect(desktopPanes.rightOpen).toBe(false);
    expect(desktopPanes.leftOpen).toBe(true);
  });

  it('keeps useful widths near the drawer breakpoint without losing the desktop choice', async () => {
    const desktop = setupPane();
    const original = desktop.open();
    await press(original.separator, 'Home');
    const minimumWidth = paneWidth(original.separator);
    await press(original.separator, 'End');
    const chosenWidth = paneWidth(original.separator);
    expect(chosenWidth).toBeGreaterThan(minimumWidth);
    await original.close();

    const { separator } = desktop.open();
    expect(paneWidth(separator)).toBe(chosenWidth);
    desktopPanes.containerWidth = 768;
    await tick();
    expect(768 - desktopPanes.widths.left - paneWidth(separator)).toBeGreaterThanOrEqual(400);

    desktopPanes.containerWidth = 832;
    await tick();
    const narrowMaximum = paneWidth(separator);
    expect(narrowMaximum).toBeLessThan(chosenWidth);
    expect(832 - desktopPanes.widths.left - narrowMaximum).toBeGreaterThanOrEqual(448);
    expect(narrowMaximum).toBe(Number(separator.getAttribute('aria-valuemax')));

    desktopPanes.containerWidth = 1280;
    await tick();
    expect(paneWidth(separator)).toBe(chosenWidth);

    desktopPanes.containerWidth = 832;
    await tick();
    await press(separator, 'Home');
    const minimum = paneWidth(separator);
    expect(minimum).toBeGreaterThanOrEqual(280);
    expect(minimum).toBeLessThan(narrowMaximum);
    expect(minimum).toBe(Number(separator.getAttribute('aria-valuemin')));
    await press(separator, 'ArrowRight');
    expect(paneWidth(separator)).toBe(minimum);
    await press(separator, 'End');
    await press(separator, 'ArrowLeft');
    expect(paneWidth(separator)).toBe(narrowMaximum);
  });
});
