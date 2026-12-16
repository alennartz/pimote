// @vitest-environment jsdom
import { flushSync } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolvedTheme } from '../../../../shared/test/theme-fixtures.js';
import { setActiveTheme, themeRuntime } from '../theme-runtime.svelte.js';
import { renderDiagram } from './mermaid-render.js';
import { mountMermaid } from './mermaid.js';

// jsdom has neither Web Workers nor image decoding. Exercise the actual parser and SVG renderer.
class DiagramWorker {
  onmessage?: (event: MessageEvent) => void;
  terminate = vi.fn();
  postMessage(source: string) {
    this.onmessage?.(new MessageEvent('message', { data: renderDiagram(source) }));
  }
}

function display(source: string) {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  vi.stubGlobal('Worker', DiagramWorker);
  const host = document.createElement('div');
  const dispose = mountMermaid(host, source);
  flushSync();
  return { host, dispose };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Mermaid fences', () => {
  it('keeps untrusted labels, click targets and images out of the page and renders a static diagram', () => {
    const source = `flowchart LR
 A["<img src=x onerror='alert(1)'>Start"] --> B@{ img: "https://example.com/evil.png", label: "End" }
 click A "https://example.com/path"`;
    const { host, dispose } = display(source);
    const image = host.querySelector('img')!;
    expect(image.src).toMatch(/^data:image\/svg\+xml;/);
    const svg = decodeURIComponent(image.src.split(',', 2)[1]);
    expect(svg).toContain('Start');
    expect(svg).not.toMatch(/example\.com|onerror|<image\b/);
    expect(host.querySelector('svg.pele, a, [onerror]')).toBeNull();
    expect(host.querySelector('code')?.textContent).toBe(source);
    expect(host.querySelector('details')?.open).toBe(true);
    image.dispatchEvent(new Event('load'));
    flushSync();
    expect(image.closest('[hidden]')).toBeNull();
    expect(host.querySelector('details')?.open).toBe(false);
    dispose?.();
  });

  it('opens the rendered diagram for zooming and returns to the inline diagram on Escape', () => {
    const { host, dispose } = display('flowchart LR\n  A --> B');
    document.body.append(host);
    try {
      const image = host.querySelector('img')!;
      image.dispatchEvent(new Event('load'));
      flushSync();
      image.click();
      flushSync();

      const viewer = host.querySelector<HTMLElement>('[role="dialog"][aria-label="Mermaid diagram"]')!;
      expect(viewer.querySelector('img')?.src).toBe(image.src);
      viewer.querySelector<HTMLButtonElement>('[aria-label="Zoom in"]')!.click();
      flushSync();
      expect(Number.parseInt(viewer.querySelector('[aria-live]')!.textContent)).toBeGreaterThan(100);

      viewer.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      flushSync();
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      expect(document.activeElement).toBe(image.closest('button'));
      expect(host.querySelector('details')?.open).toBe(false);
    } finally {
      dispose?.();
      host.remove();
    }
  });

  it('recolors the displayed diagram on a theme change without reopening the source', () => {
    const previous = themeRuntime.activeTheme;
    const { host, dispose } = display('flowchart LR\n  A --> B');
    try {
      const image = host.querySelector('img')!;
      image.dispatchEvent(new Event('load'));
      for (const color of ['#abca11', '#238aef']) {
        const theme = resolvedTheme('publisher/theme');
        theme.ui.foreground = color;
        setActiveTheme(theme);
        flushSync();
        expect(decodeURIComponent(image.src)).toContain(color);
        expect(host.querySelector('details')?.open).toBe(false);
      }
    } finally {
      dispose?.();
      themeRuntime.activeTheme = previous;
    }
  });

  it('defers layout until the fence approaches the viewport and stops pending work on disposal', () => {
    let reveal!: () => void;
    vi.stubGlobal(
      'IntersectionObserver',
      class {
        constructor(notify: (entries: Array<{ isIntersecting: boolean }>) => void) {
          reveal = () => notify([{ isIntersecting: true }]);
        }
        observe() {}
        disconnect() {}
      },
    );
    const terminate = vi.fn();
    const postMessage = vi.fn();
    vi.stubGlobal(
      'Worker',
      class {
        terminate = terminate;
        postMessage = postMessage;
      },
    );
    const host = document.createElement('div');
    const dispose = mountMermaid(host, 'graph TD; A-->B');
    flushSync();
    expect(postMessage).not.toHaveBeenCalled();
    reveal();
    expect(postMessage).toHaveBeenCalledWith('graph TD; A-->B');
    dispose?.();
    expect(terminate).toHaveBeenCalledOnce();
  });

  it('preserves the source when rendering or image decoding fails', () => {
    for (const source of ['flowchart LR\n  A -->', 'sequenceDiagram\nAlice->>Bob: Hello']) {
      const { host, dispose } = display(source);
      host.querySelector('img')?.dispatchEvent(new Event('error'));
      flushSync();
      expect(host.querySelector('details')?.open).toBe(true);
      expect(host.querySelector('code')?.textContent).toBe(source);
      dispose?.();
    }
  });

  it.each([' ', '%%{init: {}}%%\ngraph TD; A-->B', '---\ntitle: chart\n---\npie', 'a'.repeat(16_001)])('declines config and excessive or empty input', (source) => {
    const { host, dispose } = display(source);
    expect(dispose).toBeUndefined();
    expect(host.childElementCount).toBe(0);
  });
});
