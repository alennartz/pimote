// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { createRawSnippet, mount, tick, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { queryHtml, resizeEntry, StubResizeObserver } from '../../test/dom-fixtures.js';
import CollapsibleText from './CollapsibleText.svelte';
import BoundedOutput from './BoundedOutput.svelte';

let destroy: () => void;
afterEach(() => {
  destroy?.();
  vi.unstubAllGlobals();
});

it('offers expansion when wrapped tool content grows past the preview and resets the scroll on collapse', async () => {
  const target = document.createElement('div');
  const resize = new Map<Element, (height: number) => void>();
  vi.stubGlobal(
    'ResizeObserver',
    class extends StubResizeObserver {
      constructor(private callback: ResizeObserverCallback) {
        super();
      }
      override observe(el: Element) {
        resize.set(el, (height) => this.callback([resizeEntry(el, { height })], this));
      }
    },
  );
  const component = mount(CollapsibleText, {
    target,
    props: { tool: true, collapsedHeight: 'none', body: createRawSnippet(() => ({ render: () => '<pre>Result</pre>' })) },
  });
  destroy = () => unmount(component);
  await tick();
  const body = queryHtml(target, '.collapsible-body');
  const setHeight = resize.get(queryHtml(target, 'pre'))!;
  setHeight(160);
  await tick();
  expect(target.querySelector('button')).toBeNull();
  setHeight(161);
  await tick();
  const toggle = queryHtml(target, 'button');
  expect(toggle.textContent).toContain('Show more');
  toggle.click();
  await tick();
  expect(body.dataset.state).toBe('expanded');
  body.scrollTop = 75;
  toggle.click();
  await tick();
  expect(body.dataset.state).toBe('clamped');
  expect(body.scrollTop).toBe(0);
  setHeight(120);
  await tick();
  expect(target.querySelector('button')).toBeNull();
});

it('follows live tool output without a toggle, then previews from the start', async () => {
  const target = document.createElement('div');
  const live = fromStore(writable(true));
  const component = mount(BoundedOutput, {
    target,
    props: {
      tool: true,
      bounded: true,
      text: 'output\n'.repeat(30),
      get streaming() {
        return live.current;
      },
    },
  });
  destroy = () => unmount(component);
  await tick();
  const body = queryHtml(target, '.collapsible-body');
  expect(body.dataset.state).toBe('capped');
  expect(target.querySelector('button')).toBeNull();
  body.scrollTop = 200;
  live.current = false;
  await tick();
  expect(body.scrollTop).toBe(0);
  expect(body.dataset.state).toBe('clamped');
  expect(queryHtml(target, 'button').textContent).toContain('Show more');
});

it('keeps the source scroll area expanded after a stream settles, then returns to a preview', async () => {
  const target = document.createElement('div');
  const live = fromStore(writable(true));
  const component = mount(CollapsibleText, {
    target,
    props: {
      tool: true,
      needsCollapse: true,
      collapsedHeight: '400px',
      horizontalScrollLabel: 'Source code',
      get autoExpand() {
        return live.current;
      },
      body: createRawSnippet(() => ({ render: () => '<pre>Source</pre>' })),
    },
  });
  destroy = () => unmount(component);
  await tick();
  const body = queryHtml(target, '[aria-label="Source code"]');
  expect(body.dataset.state).toBe('expanded');
  live.current = false;
  await tick();
  expect(body.dataset.state).toBe('expanded');
  queryHtml(target, 'button').click();
  await tick();
  expect(body.dataset.state).toBe('clamped');
});
