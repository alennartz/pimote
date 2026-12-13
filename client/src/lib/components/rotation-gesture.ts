import type { Attachment } from 'svelte/attachments';

export type MenuAnchor = { getBoundingClientRect(): DOMRect };

/** The bar owns vertical swipes. Row presses leave both axes to SwipeableCard
 * and native scrolling, and only claim a stationary hold. */
export function rotationGesture(kind: 'bar' | 'lock' | 'row', open: (anchor: MenuAnchor) => void): Attachment<HTMLButtonElement> {
  return (button) => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    let press: PointerEvent | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let suppress = false;

    function cancel() {
      clearTimeout(timer);
      press = undefined;
    }
    function show(event: MouseEvent | undefined = press) {
      cancel();
      suppress = true;
      const point = event && new DOMRect(event.clientX, event.clientY, 0, 0);
      open(point ? { getBoundingClientRect: () => point } : button);
    }
    button.addEventListener(
      'pointerdown',
      (event) => {
        if (!event.isPrimary || event.button !== 0) {
          return;
        }
        cancel();
        press = event;
        suppress = false;
        if (kind !== 'row') {
          button.setPointerCapture?.(event.pointerId);
        }
        if (kind !== 'bar') {
          timer = setTimeout(show, 500);
        }
      },
      options,
    );
    button.addEventListener(
      'pointermove',
      (event) => {
        if (press?.pointerId !== event.pointerId || Math.hypot(event.clientX - press.clientX, event.clientY - press.clientY) < 9) {
          return;
        }
        clearTimeout(timer);
        if (kind !== 'row') {
          suppress = true;
        }
      },
      options,
    );
    button.addEventListener(
      'pointerup',
      (event) => {
        if (press?.pointerId !== event.pointerId) {
          return;
        }
        const up = press.clientY - event.clientY;
        if (kind !== 'row' && up > 16 && up > Math.abs(event.clientX - press.clientX)) {
          show();
        } else {
          cancel();
        }
      },
      options,
    );
    button.addEventListener('pointercancel', cancel, options);
    button.addEventListener('lostpointercapture', cancel, options);
    button.addEventListener(
      'contextmenu',
      (event) => {
        event.preventDefault();
        show(event);
      },
      options,
    );
    button.addEventListener(
      'keydown',
      (event) => {
        if ((kind !== 'row' && event.key === 'ArrowUp') || event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) {
          event.preventDefault();
          show();
        }
      },
      options,
    );
    button.addEventListener(
      'click',
      (event) => {
        if (suppress && event.detail !== 0) {
          event.preventDefault();
          event.stopImmediatePropagation();
        }
        suppress = false;
      },
      { ...options, capture: true },
    );
    return () => {
      cancel();
      controller.abort();
    };
  };
}
