// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeHistoryReview from './ChangeHistoryReview.svelte';
import { ChangeHistoryReview as ReviewModel } from './review.svelte.js';
import { counts, history, transport } from './fixtures.test-support.js';

let component: ReturnType<typeof mount> | undefined;
let review: ReviewModel;
let target: HTMLDivElement;

beforeEach(async () => {
  const wire = transport();
  review = new ReviewModel(wire.port, { sessionId: 'session', historyId: 'root' });
  await review.setConnectionState(true);
  target = document.createElement('div');
  document.body.append(target);
  component = mount(ChangeHistoryReview, { target, props: { review } });
  await tick();
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  review.dispose();
  document.body.replaceChildren();
});

async function useTransport(wire: ReturnType<typeof transport>): Promise<void> {
  if (component) {
    await unmount(component);
  }
  review.dispose();
  target.replaceChildren();
  review = new ReviewModel(wire.port, { sessionId: 'session', historyId: 'root' });
  await review.setConnectionState(true);
  component = mount(ChangeHistoryReview, { target, props: { review } });
  await tick();
}

function button(name: string): HTMLButtonElement {
  const result = [...target.querySelectorAll('button')].find((item) => item.textContent?.includes(name));
  expect(result).toBeDefined();
  return result!;
}

describe('session change review', () => {
  it('opens the recorded summary and shows a selected file patch', async () => {
    expect(target.textContent).toContain('Session changes');
    expect(target.textContent).toContain('Changed files');
    expect(target.textContent).toContain('a.txt');
    button('a.txt').click();
    await tick();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
  });

  it('selects the first patch and restores focus after mobile file browsing', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await vi.waitFor(() => expect(button('a.txt').getAttribute('aria-pressed')).toBe('true'));
      const selected = button('b.txt');
      selected.click();
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:b:file-b'));
      button('Changed files').click();
      await tick();
      expect(selected.getAttribute('aria-pressed')).toBe('true');
      await vi.waitFor(() => expect(document.activeElement).toBe(selected));
    } finally {
      window.matchMedia = previous;
    }
  });

  it('navigates the changed-file directories with the keyboard', async () => {
    const wire = transport((command) =>
      command.type === 'compare_change_history'
        ? {
            id: 'comparison',
            success: true,
            data: {
              comparison: {
                from: command.from,
                to: command.to,
                repositories: command.repoIds.map((checkoutId) => ({
                  kind: 'available',
                  checkoutId,
                  summary: counts(1),
                  incomplete: false,
                  files: [{ key: 'file', path: 'src/module/file.ts', status: 'modified', content: 'text', added: 1, removed: 0 }],
                })),
              },
            },
          }
        : undefined,
    );
    await useTransport(wire);
    const folders = [...target.querySelectorAll<HTMLElement>('summary')];
    const src = folders.find((item) => item.textContent?.trim() === 'src');
    const module = folders.find((item) => item.textContent?.trim() === 'module');
    expect(src).toBeDefined();
    expect(module).toBeDefined();
    src!.focus();
    src!.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(document.activeElement).toBe(module);
  });

  it('shows omitted content and known endpoint sizes without claiming zero line changes', async () => {
    const wire = transport((command) => {
      if (command.type === 'compare_change_history') {
        return {
          id: 'comparison',
          success: true,
          data: {
            comparison: {
              from: command.from,
              to: command.to,
              repositories: command.repoIds.map((checkoutId) => ({
                kind: 'available',
                checkoutId,
                summary: { ...counts(1), unknownLines: true, unknownContents: true },
                incomplete: false,
                files: [
                  { key: 'large', path: 'large.bin', status: 'modified', content: 'omitted', added: null, removed: null, beforeSize: 1024 * 1024, afterSize: 12 * 1024 * 1024 },
                ],
              })),
            },
          },
        };
      }
      if (command.type === 'get_change_patch') {
        return { id: 'patch', success: true, data: { patch: { kind: 'omitted' } } };
      }
      return undefined;
    });
    await useTransport(wire);
    await vi.waitFor(() => expect(target.textContent).toContain('File contents were omitted'));
    expect(target.textContent).toContain('1 MB');
    expect(target.textContent).toContain('12 MB');
    expect(target.textContent).toContain('Some line counts unknown');
  });

  it('does not claim omitted contents are unchanged when no difference is known', async () => {
    const wire = transport((command) =>
      command.type === 'compare_change_history'
        ? {
            id: 'comparison',
            success: true,
            data: {
              comparison: {
                from: command.from,
                to: command.to,
                repositories: command.repoIds.map((checkoutId) => ({
                  kind: 'available',
                  checkoutId,
                  summary: { ...counts(0), unknownContents: true },
                  incomplete: false,
                  files: [],
                })),
              },
            },
          }
        : undefined,
    );
    await useTransport(wire);
    expect(target.textContent).toContain('No known file changes');
    expect(target.textContent).toContain('Some file contents unknown');
    expect(target.textContent).toContain('Some line counts unknown');
  });

  it('reports an unavailable transcript anchor without hiding the comparison', async () => {
    const recorded = history('root');
    const points = recorded.points.map((point, index) => (index === recorded.points.length - 1 ? { ...point, anchor: { kind: 'unavailable' as const } } : point));
    await useTransport(transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: { ...recorded, points } } } : undefined)));
    expect(target.textContent).toContain('Transcript anchor unavailable');
    expect(target.textContent).toContain('a.txt');
  });

  it('distinguishes unknown timeline deltas from unavailable endpoints', async () => {
    expect(target.textContent).toContain('Some timeline changes are unknown');
    expect(target.textContent).not.toContain('Capture unavailable for this repository');
    expect(target.textContent).toContain('a.txt');
  });

  it('restores the original change when a mobile seek is cancelled', async () => {
    button('Explore timeline').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    const marker = target.querySelector<HTMLButtonElement>('button[aria-label^="Change 1 ·"]')!;
    const geometry = vi
      .spyOn(HTMLElement.prototype, 'getBoundingClientRect')
      .mockReturnValue({ left: 0, right: 520, top: 0, bottom: 64, x: 0, y: 0, width: 520, height: 64, toJSON: () => ({}) });
    try {
      marker.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: 260, clientY: 20 }));
      marker.dispatchEvent(new PointerEvent('pointermove', { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: 100, clientY: 20 }));
      await vi.waitFor(() => expect(target.textContent).toContain('Change 2 of 5'));
      marker.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true, pointerId: 1, isPrimary: true, pointerType: 'touch', button: 0, clientX: 100, clientY: 20 }));
      await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    } finally {
      geometry.mockRestore();
    }
  });

  it('returns from the timeline to the session summary', async () => {
    button('Explore timeline').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    button('Session changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Changed files'));
    expect(target.textContent).toContain('Session start → latest snapshot');
  });

  it('seeks, pins a reverse range, moves each endpoint, and returns to browsing', async () => {
    button('Explore timeline').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    const next = target.querySelector<HTMLButtonElement>('button[aria-label="Next change"]')!;
    next.click();
    await tick();
    next.click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 3 of 5'));
    button('Start range here').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Pinned Δ3'));
    target.querySelector<HTMLButtonElement>('button[aria-label="Previous change"]')!.click();
    await vi.waitFor(() => expect(target.textContent).toContain('End Δ2'));
    button('Start at baseline').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Pinned baseline'));
    button('End at latest').click();
    await vi.waitFor(() => expect(target.textContent).toContain('End latest'));
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 5 of 5'));
    const timeline = target.querySelector<HTMLElement>('[aria-label="Change timeline"]')!;
    timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    timeline.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    await vi.waitFor(() => expect(target.textContent).toContain('Change 5 of 5'));
  });
});
