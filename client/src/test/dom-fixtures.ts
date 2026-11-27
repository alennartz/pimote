/** Typed DOM fixtures for jsdom tests.
 *
 *  jsdom lacks ResizeObserver/IntersectionObserver and returns plain objects
 *  for geometry APIs, so tests hand-build them. These factories produce
 *  complete, correctly typed values instead of partial objects held together
 *  by type assertions. */

/** Typed jsdom stand-in for ResizeObserver. Extend it to record callbacks or
 *  observed targets; the bare class only satisfies the `??=` global stub. */
export class StubResizeObserver implements ResizeObserver {
  observe(_target: Element, _options?: ResizeObserverOptions): void {}
  unobserve(_target: Element): void {}
  disconnect(): void {}
}

/** Complete DOMRect built from x/y/width/height, with derived edges. */
export function domRect(init: { x?: number; y?: number; width?: number; height?: number } = {}): DOMRect {
  const x = init.x ?? 0;
  const y = init.y ?? 0;
  const width = init.width ?? 0;
  const height = init.height ?? 0;
  return {
    x,
    y,
    width,
    height,
    get top() {
      return y;
    },
    get right() {
      return x + width;
    },
    get bottom() {
      return y + height;
    },
    get left() {
      return x;
    },
    toJSON() {
      return { x, y, width, height, top: y, right: x + width, bottom: y + height, left: x };
    },
  };
}

/** Complete ResizeObserverEntry for firing recorded observer callbacks. */
export function resizeEntry(target: Element, contentRect: { x?: number; y?: number; width?: number; height?: number } = {}): ResizeObserverEntry {
  const box: ResizeObserverSize = { blockSize: contentRect.height ?? 0, inlineSize: contentRect.width ?? 0 };
  return { target, contentRect: domRect(contentRect), borderBoxSize: [box], contentBoxSize: [box], devicePixelContentBoxSize: [box] };
}

/** Complete IntersectionObserverEntry. `target` defaults to a detached div so
 *  tests that only toggle `isIntersecting` stay one-liners. */
export function intersectionEntry(
  init: {
    target?: Element;
    isIntersecting?: boolean;
    intersectionRatio?: number;
    boundingClientRect?: DOMRectReadOnly;
    intersectionRect?: DOMRectReadOnly;
    rootBounds?: DOMRectReadOnly | null;
    time?: number;
  } = {},
): IntersectionObserverEntry {
  const boundingClientRect = init.boundingClientRect ?? domRect();
  const intersectionRect = init.intersectionRect ?? domRect();
  const ratio = init.intersectionRatio ?? (init.isIntersecting ? 1 : 0);
  return {
    target: init.target ?? document.createElement('div'),
    isIntersecting: init.isIntersecting ?? ratio > 0,
    intersectionRatio: ratio,
    boundingClientRect,
    intersectionRect: init.isIntersecting === false ? domRect() : intersectionRect,
    rootBounds: init.rootBounds ?? null,
    time: init.time ?? 0,
  };
}

/** `querySelector` narrowed to HTMLElement. Throws with the selector when the
 *  element is missing or not an HTML element, instead of failing later at the
 *  call site. */
export function queryHtml(target: ParentNode, selector: string): HTMLElement {
  const element = target.querySelector(selector);
  if (!(element instanceof HTMLElement)) {
    throw new Error(`expected HTMLElement for selector ${selector}, got ${String(element)}`);
  }
  return element;
}
