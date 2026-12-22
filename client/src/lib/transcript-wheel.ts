function isElement(node: EventTarget): node is Element {
  return 'nodeType' in node && node.nodeType === Node.ELEMENT_NODE;
}

function nestedScrollerTakesWheel(event: WheelEvent): boolean {
  for (const node of event.composedPath()) {
    if (node === event.currentTarget) {
      break;
    }
    if (!isElement(node) || node.scrollHeight <= node.clientHeight) {
      continue;
    }
    const style = getComputedStyle(node);
    if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') {
      continue;
    }
    if (style.overscrollBehaviorY === 'contain' || style.overscrollBehaviorY === 'none') {
      return true;
    }
    if (event.deltaY < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1) {
      return true;
    }
  }
  return false;
}

// Native smooth scrolling can retain a destination measured from the old top
// when history grows. Spend only input distance, relative to the bottom-origin
// scrollTop. Neither a frame nor its remaining distance depends on page height.
export function createTranscriptWheel() {
  let frame: number | null = null;
  let remaining = 0;
  let lastTime = 0;

  function cancel() {
    if (frame !== null) {
      cancelAnimationFrame(frame);
    }
    frame = null;
    remaining = 0;
  }

  function advance(list: HTMLElement, time: number) {
    const elapsed = Math.min(24, Math.max(0, time - lastTime));
    lastTime = time;
    const fraction = 1 - Math.exp(-elapsed / 45);
    const pixels = Math.abs(remaining);
    const step = Math.sign(remaining) * Math.min(pixels, Math.max(1, Math.round(pixels * fraction)));
    list.scrollTop += step / window.devicePixelRatio;
    remaining -= step;
    frame = remaining ? requestAnimationFrame((next) => advance(list, next)) : null;
  }

  function onWheel(event: WheelEvent & { currentTarget: HTMLElement }) {
    const list = event.currentTarget;
    const mode = event.deltaMode;
    if (event.defaultPrevented || !event.cancelable || event.ctrlKey || event.metaKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) {
      return;
    }
    if (list.scrollHeight <= list.clientHeight || nestedScrollerTakesWheel(event)) {
      return;
    }

    event.preventDefault();
    const unit = mode === WheelEvent.DOM_DELTA_LINE ? 16 : mode === WheelEvent.DOM_DELTA_PAGE ? list.clientHeight : 1;
    const delta = event.deltaY * unit;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      cancel();
      list.scrollTop += delta;
      return;
    }
    if (remaining * delta < 0) {
      cancel();
    }
    remaining += Math.round(delta * window.devicePixelRatio);
    if (frame === null && remaining) {
      lastTime = performance.now();
      frame = requestAnimationFrame((time) => advance(list, time));
    }
  }

  return {
    onWheel,
    cancel,
    get active() {
      return frame !== null;
    },
  };
}
