// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, unmount } from 'svelte';
import type { WorkspaceInfo } from '@pimote/shared';
import MemberPicker from './MemberPicker.svelte';

// bits-ui popper layers expect browser APIs jsdom doesn't ship.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

function makeWorkspace(overrides: Partial<WorkspaceInfo> & Pick<WorkspaceInfo, 'path' | 'name'>): WorkspaceInfo {
  return {
    nature: 'code',
    shortcutCount: 0,
    favorite: false,
    archived: false,
    tags: [],
    missing: false,
    activeConversationCount: 0,
    externalProcessCount: 0,
    ...overrides,
  };
}

const alpha = makeWorkspace({ path: '/w/alpha', name: 'alpha' });
const beta = makeWorkspace({ path: '/w/beta', name: 'beta', nature: 'agent' });

function row(name: string): HTMLElement {
  const found = [...document.querySelectorAll<HTMLElement>('button, label')].find((el) => el.textContent?.includes(name));
  if (!found) {
    throw new Error(`candidate row not found: ${name}`);
  }
  return found;
}

function checkboxIn(el: HTMLElement): HTMLInputElement {
  const box = el.querySelector('input[type="checkbox"]');
  if (!(box instanceof HTMLInputElement)) {
    throw new Error('no checkbox in row');
  }
  return box;
}

function render(candidates: Array<WorkspaceInfo>, selectedPaths: Array<string> = []) {
  const target = document.createElement('div');
  document.body.append(target);
  const onToggle = vi.fn();
  const component = mount(MemberPicker, { target, props: { candidates, selectedPaths, onToggle } });
  return {
    onToggle,
    destroy: () => {
      void unmount(component);
      document.body.innerHTML = '';
    },
  };
}

let destroy: (() => void) | null = null;
afterEach(() => {
  destroy?.();
  destroy = null;
});

describe('MemberPicker', () => {
  it('renders code and agent candidates as checkbox rows', () => {
    ({ destroy } = render([alpha, beta]));

    expect(document.body.querySelectorAll('input[type="checkbox"]')).toHaveLength(2);
    expect(row('alpha')).toBeTruthy();
    expect(row('beta')).toBeTruthy();
  });

  it('reflects the caller-owned selection in the checkbox states', () => {
    ({ destroy } = render([alpha, beta], ['/w/alpha']));

    expect(checkboxIn(row('alpha')).checked).toBe(true);
    expect(checkboxIn(row('beta')).checked).toBe(false);
  });

  it('toggles candidates through onToggle with the workspace path', () => {
    const ctx = render([alpha, beta]);
    destroy = ctx.destroy;

    row('beta').click();

    expect(ctx.onToggle).toHaveBeenCalledWith('/w/beta');
    expect(ctx.onToggle).not.toHaveBeenCalledWith('/w/alpha');
  });
});
