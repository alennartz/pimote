import { StubResizeObserver } from './dom-fixtures.js';

if (typeof window !== 'undefined') {
  window.ResizeObserver ??= StubResizeObserver;
}
