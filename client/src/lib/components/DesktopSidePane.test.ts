// @vitest-environment jsdom
import { mount, tick, unmount, createRawSnippet } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, describe, expect, it } from 'vitest';
import DesktopSidePane from './DesktopSidePane.svelte';

const mounted = new Set<ReturnType<typeof mount>>();

function setupPane() {
  const containerWidth = fromStore(writable(1280));
  const preferredWidth = fromStore(writable<number | undefined>(undefined));
  const children = createRawSnippet(() => ({ render: () => '<div>Panels</div>' }));

  function open() {
    const component = mount(DesktopSidePane, {
      target: document.body,
      props: {
        get containerWidth() {
          return containerWidth.current;
        },
        get preferredWidth() {
          return preferredWidth.current;
        },
        set preferredWidth(width) {
          preferredWidth.current = width;
        },
        children,
      },
    });
    mounted.add(component);
    const separator = document.querySelector<HTMLElement>('[role="separator"][aria-label="Resize panels"]')!;
    return {
      separator,
      async close() {
        await unmount(component);
        mounted.delete(component);
      },
    };
  }

  return { containerWidth, open };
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
});

describe('DesktopSidePane', () => {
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
    desktop.containerWidth.current = 768;
    await tick();
    const narrowMaximum = paneWidth(separator);
    expect(narrowMaximum).toBeLessThan(chosenWidth);
    expect(768 - narrowMaximum).toBeGreaterThanOrEqual(400);
    expect(narrowMaximum).toBe(Number(separator.getAttribute('aria-valuemax')));

    desktop.containerWidth.current = 1280;
    await tick();
    expect(paneWidth(separator)).toBe(chosenWidth);

    desktop.containerWidth.current = 768;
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
