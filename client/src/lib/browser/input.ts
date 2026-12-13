import { buildKeyboardInputMessage } from './agent-browser/viewport-keyboard';
import { mapCanvasPointToViewport } from './agent-browser/viewport-pointer';
import type { DrawnFrame } from './agent-browser/viewport-pointer';
import type { Point } from './feedback';

export function position(canvas: HTMLCanvasElement, frame: DrawnFrame, event: MouseEvent) {
  const point = mapCanvasPointToViewport(event.clientX, event.clientY, canvas.getBoundingClientRect(), frame, canvas.width, canvas.height);
  if (!point) {
    return null;
  }
  return {
    x: Math.min(Math.ceil(frame.width / frame.pageScaleFactor) - 1, Math.max(0, point.x)),
    y: Math.min(Math.ceil(frame.height / frame.pageScaleFactor) - 1, Math.max(0, point.y)),
  };
}

export function mouse(event: MouseEvent, point: Point, eventType: string) {
  const { buttons, altKey, ctrlKey, metaKey, shiftKey } = event;
  const held = buttons & 1 ? 'left' : buttons & 2 ? 'right' : buttons & 4 ? 'middle' : 'none';
  return {
    type: 'input_mouse',
    eventType,
    ...point,
    buttons,
    button: eventType === 'mouseMoved' ? held : (['left', 'middle', 'right'][event.button] ?? 'none'),
    modifiers: +altKey | (+ctrlKey << 1) | (+metaKey << 2) | (+shiftKey << 3),
    clickCount: eventType === 'mousePressed' ? 1 : 0,
  };
}

export function forwardKey(event: KeyboardEvent, send: (message: ReturnType<typeof buildKeyboardInputMessage>) => void) {
  event.stopPropagation();
  if (event.isComposing || event.key === 'Process' || event.key === 'Unidentified') {
    return;
  }
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'v') {
    return;
  }
  event.preventDefault();
  send(buildKeyboardInputMessage(event, event.type === 'keydown' ? 'keyDown' : 'keyUp'));
}
