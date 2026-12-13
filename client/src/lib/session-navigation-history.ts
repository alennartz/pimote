import { isMobileViewport } from './mobile-viewport.svelte.js';
import { rotation } from './stores/rotation.svelte.js';
import { sessionRegistry } from './stores/session-registry.svelte.js';

const home = Symbol('home');
const overview = Symbol('overview');
type Visit = string | typeof home | typeof overview;

function currentVisit(route: string | null, sessionId?: string): Visit | undefined {
  switch (route) {
    case '/':
      return home;
    case '/sessions':
      return overview;
    case '/sessions/[sessionId]':
      return sessionId;
    default:
      return undefined;
  }
}

function isElement(target: EventTarget | null): target is Element {
  return !!target && 'closest' in target && typeof target.closest === 'function';
}

function ownsArrows(target: EventTarget | null): boolean {
  if (!isElement(target)) {
    return false;
  }
  // The composer receives focus automatically after rotation.
  if (target.closest('textarea#session-composer') && 'value' in target) {
    return target.value !== '';
  }
  return !!target.closest(
    'input, textarea, select, [contenteditable], [role="textbox"], [role="slider"], [role="separator"], [role="tablist"], [role="menu"], [role="listbox"], [role="tree"]',
  );
}

/** Rotation replaces browser entries, so keep a separate trail of committed views. */
export function createSessionHistory() {
  const visits: Array<Visit> = [];
  let cursor = -1;

  function record(route: string | null, sessionId?: string) {
    const visit = currentVisit(route, sessionId);
    if (visit === undefined || visits[cursor] === visit) {
      return;
    }
    visits.splice(cursor + 1, Infinity, visit);
    cursor++;
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') {
      return;
    }
    if (event.defaultPrevented || event.isComposing || event.repeat || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) {
      return;
    }
    if (isMobileViewport() || ownsArrows(event.target)) {
      return;
    }
    if (document.querySelector('[data-rotation-protected], :is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [data-state="closed"])')) {
      return;
    }

    const step = event.key === 'ArrowLeft' ? -1 : 1;
    for (let i = cursor + step; i >= 0 && i < visits.length; i += step) {
      const visit = visits[i];
      if (visit === visits[cursor] || (typeof visit === 'string' && !sessionRegistry.isActiveSession(visit))) {
        continue;
      }
      event.preventDefault();
      cursor = i;
      if (visit === home) {
        sessionRegistry.goHome();
      } else if (visit === overview) {
        rotation.openOverview();
      } else {
        rotation.select(visit);
      }
      return;
    }
  }

  return { record, keydown };
}
