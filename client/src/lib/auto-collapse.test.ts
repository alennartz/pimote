// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import { isFullyOffscreen, observeFullyOffscreen } from './auto-collapse.js';
import type { OffscreenObserverFactory } from './auto-collapse.js';

function entry(isIntersecting: boolean): IntersectionObserverEntry {
  return { isIntersecting } as IntersectionObserverEntry;
}

describe('isFullyOffscreen', () => {
  it('is true when an entry is not intersecting', () => {
    expect(isFullyOffscreen([entry(false)])).toBe(true);
  });

  it('is false when the entry is intersecting', () => {
    expect(isFullyOffscreen([entry(true)])).toBe(false);
  });

  it('uses the latest visibility when a block leaves and returns in one batch', () => {
    expect(isFullyOffscreen([entry(false), entry(true)])).toBe(false);
  });

  it('is false with no entries', () => {
    expect(isFullyOffscreen([])).toBe(false);
  });
});

/** Fake observer factory that captures the callback so tests can drive it. */
function fakeFactory() {
  let emit: ((entries: ReadonlyArray<IntersectionObserverEntry>) => void) | undefined;
  const observe = vi.fn();
  // A real observer stops delivering entries once disconnected.
  const disconnect = vi.fn(() => {
    emit = undefined;
  });
  const make: OffscreenObserverFactory = (onIntersect) => {
    emit = onIntersect;
    return { observe, disconnect };
  };
  return {
    make,
    observe,
    disconnect,
    emit: (entries: ReadonlyArray<IntersectionObserverEntry>) => emit?.(entries),
  };
}

describe('observeFullyOffscreen', () => {
  const el = document.createElement('div');

  function transcript() {
    const f = fakeFactory();
    const list = document.createElement('div');
    list.className = 'message-list';
    const block = document.createElement('div');
    list.append(block);
    list.getBoundingClientRect = () => new DOMRect(0, 0, 400, 300);
    return { f, list, block };
  }

  it.each([
    { nativeOffset: -190, scenario: 'clamps to the new top' },
    { nativeOffset: -90, scenario: 'already preserves the reading position' },
  ])('keeps the same text in view when the browser $scenario', ({ nativeOffset }) => {
    const { f, list, block } = transcript();
    let height = 240;
    block.getBoundingClientRect = () => new DOMRect(0, 300 - 50 - height - list.scrollTop, 400, height);
    observeFullyOffscreen(
      block,
      () => {
        height = 30;
        list.scrollTop = nativeOffset;
      },
      f.make,
    );
    f.emit([entry(true)]);
    list.scrollTop = -300;
    const before = block.getBoundingClientRect().top;
    f.emit([entry(false)]);
    expect(height).toBe(30);
    expect(block.getBoundingClientRect().top).toBe(before);
  });

  it('ignores a queued exit if the block is partially visible again', () => {
    const { f, block } = transcript();
    block.getBoundingClientRect = () => new DOMRect(0, 299, 400, 200);
    const collapse = vi.fn();
    observeFullyOffscreen(block, collapse, f.make);
    f.emit([entry(true)]);
    f.emit([entry(false)]);
    expect(collapse).not.toHaveBeenCalled();
  });

  it('leaves the tail pinned when a block exits above the viewport', () => {
    const { f, list, block } = transcript();
    let height = 240;
    block.getBoundingClientRect = () => new DOMRect(0, -10 - height - list.scrollTop, 400, height);
    list.scrollTop = -100;
    observeFullyOffscreen(block, () => (height = 30), f.make);
    f.emit([entry(true)]);
    list.scrollTop = 0;
    f.emit([entry(false)]);
    expect(height).toBe(30);
    expect(list.scrollTop).toBe(0);
  });

  it('observes the element', () => {
    const f = fakeFactory();
    observeFullyOffscreen(el, () => {}, f.make);
    expect(f.observe).toHaveBeenCalledWith(el);
  });

  it('fires once and disconnects when the element scrolls offscreen', () => {
    const f = fakeFactory();
    const onOffscreen = vi.fn();
    observeFullyOffscreen(el, onOffscreen, f.make);
    f.emit([entry(true)]);
    expect(onOffscreen).not.toHaveBeenCalled();
    expect(f.disconnect).not.toHaveBeenCalled();
    f.emit([entry(false)]);
    f.emit([entry(false)]);
    expect(onOffscreen).toHaveBeenCalledTimes(1);
    expect(f.disconnect).toHaveBeenCalledTimes(1);
  });

  it('does not collapse a block that is already offscreen when observation starts', () => {
    const f = fakeFactory();
    const onOffscreen = vi.fn();
    observeFullyOffscreen(el, onOffscreen, f.make);
    f.emit([entry(false)]);
    expect(onOffscreen).not.toHaveBeenCalled();

    f.emit([entry(true)]);
    f.emit([entry(false)]);
    expect(onOffscreen).toHaveBeenCalledTimes(1);
  });

  it('disposer disconnects the observer', () => {
    const f = fakeFactory();
    const dispose = observeFullyOffscreen(el, () => {}, f.make);
    dispose();
    expect(f.disconnect).toHaveBeenCalledTimes(1);
  });

  it('is a no-op when no observer is available', () => {
    const onOffscreen = vi.fn();
    const dispose = observeFullyOffscreen(el, onOffscreen, null);
    expect(() => dispose()).not.toThrow();
    expect(onOffscreen).not.toHaveBeenCalled();
  });
});
