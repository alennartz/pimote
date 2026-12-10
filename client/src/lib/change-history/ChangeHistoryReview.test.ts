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

  it('shows the desktop timeline with all session changes and selects a change directly', async () => {
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
    expect(target.querySelector('[aria-label="Change timeline"]')).not.toBeNull();
    expect(target.textContent).not.toContain('Explore timeline');
    target.querySelector<HTMLButtonElement>('button[aria-label^="Change 2 ·"]')!.click();
    await vi.waitFor(() => expect(target.textContent).toContain('root:11>12:a:file-a'));
    expect(target.querySelector('[aria-label="Change timeline"]')).not.toBeNull();
  });

  it('switches diff layouts without changing the selected file or range', async () => {
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>11:a:file-a'));
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).not.toBeNull();
    button('b.txt').click();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>11:b:file-b'));
    button('Unified').click();
    await tick();
    expect(target.querySelector('[aria-label="Unified diff"]')).not.toBeNull();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).toBeNull();
    expect(button('b.txt').getAttribute('aria-pressed')).toBe('true');
    expect(target.textContent).toContain('Snapshot 11');
    expect(target.textContent).toContain('Session start');
    button('Split view').click();
    await tick();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).not.toBeNull();
    expect(target.textContent).toContain('root:10>11:b:file-b');
  });

  it('filters changed files without hiding the selected patch', async () => {
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
    const search = target.querySelector<HTMLInputElement>('[aria-label="Search changed files"]')!;
    search.value = 'B.TXT';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(target.querySelector('button[title="a.txt"]')).toBeNull();
    expect(target.querySelector('button[title="b.txt"]')).not.toBeNull();
    expect(target.textContent).toContain('root:10>18:a:file-a');
    search.value = 'missing';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(target.textContent).toContain('No matching files.');
    search.value = '';
    search.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    expect(button('a.txt').getAttribute('aria-pressed')).toBe('true');
  });

  it('shows a self-contained unified diff on narrow screens', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await useTransport(transport());
      await vi.waitFor(() => expect(target.querySelector('[aria-label="Unified diff"]')).not.toBeNull());
      expect(target.querySelector('[aria-label="Side-by-side diff"]')).toBeNull();
      expect(target.textContent).toContain('Recorded session');
      expect(target.textContent).toContain('5 recorded changes');
      expect(target.querySelector('[aria-label="Selected patch"]')?.textContent?.replaceAll(/\s+/g, ' ')).toContain('Start → S18');
    } finally {
      window.matchMedia = previous;
    }
  });

  it('keeps mobile details usable before history loads', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await unmount(component!);
      review.dispose();
      target.replaceChildren();
      review = new ReviewModel(transport().port, { sessionId: 'session', historyId: 'root' });
      component = mount(ChangeHistoryReview, { target, props: { review } });
      await tick();
      expect(target.textContent).toContain('Loading session changes');
      target.querySelector<HTMLElement>('[aria-label="Review details"]')!.click();
      await tick();
      expect(button('Session summary').disabled).toBe(true);
    } finally {
      window.matchMedia = previous;
    }
  });

  it('returns to the mobile summary through review details', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await useTransport(transport());
      await review.explore();
      await tick();
      const details = target.querySelector<HTMLElement>('[aria-label="Review details"]')!;
      details.click();
      button('Session summary').click();
      await vi.waitFor(() => {
        expect(review.state.mode).toBe('summary');
        expect(target.textContent).toContain('root:10>18:a:file-a');
      });
      expect(document.activeElement).toBe(details);
    } finally {
      window.matchMedia = previous;
    }
  });

  it('opens the mobile diff first and keeps the file selection across tabs', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await useTransport(transport());
      await vi.waitFor(() => expect(button('Unified diff').getAttribute('aria-selected')).toBe('true'));
      expect(target.querySelector<HTMLElement>('[aria-label="Changed files"]')?.hidden).toBe(true);
      button('Files (2)').click();
      await tick();
      const selected = button('b.txt');
      selected.click();
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:b:file-b'));
      expect(button('Unified diff').getAttribute('aria-selected')).toBe('true');
      expect(target.querySelector<HTMLElement>('[aria-label="Selected patch"]')?.contains(document.activeElement)).toBe(true);
      button('Files (2)').click();
      await tick();
      expect(selected.getAttribute('aria-pressed')).toBe('true');
      button('Files (2)').dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
      await tick();
      expect(document.activeElement).toBe(button('Unified diff'));
      expect(button('Unified diff').getAttribute('aria-selected')).toBe('true');
    } finally {
      window.matchMedia = previous;
    }
  });

  it('selects a mobile patch from the file picker', async () => {
    const previous = window.matchMedia;
    window.matchMedia = vi.fn(() => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList);
    try {
      await useTransport(transport());
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
      const picker = target.querySelector<HTMLSelectElement>('[aria-label="Select changed file"]')!;
      const option = [...picker.options].find((item) => item.textContent?.endsWith('b.txt'))!;
      picker.value = option.value;
      picker.dispatchEvent(new Event('change', { bubbles: true }));
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:b:file-b'));
      expect(button('Unified diff').getAttribute('aria-selected')).toBe('true');
      expect(picker.selectedOptions[0].textContent).toContain('b.txt');
      expect(target.textContent).toContain('2 of 2');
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

  it('distinguishes timeline capture gaps from unavailable comparison endpoints', async () => {
    expect(target.textContent).toContain('2 unavailable captures');
    expect(target.textContent).not.toContain('Capture unavailable for this repository');
    expect(target.textContent).toContain('a.txt');
  });

  it('keeps a capture gap visible and allows a range when no changes are known', async () => {
    const source = history();
    const recorded = { ...source, scope: source.scope.slice(0, 1), points: [source.points[0], source.points[6]] };
    const wire = transport((command) => {
      if (command.type === 'get_change_history') {
        return { id: 'history', success: true, data: { history: recorded } };
      }
      if (command.type === 'compare_change_history') {
        return { id: 'comparison', success: true, data: { comparison: { from: command.from, to: command.to, repositories: [{ kind: 'unavailable', checkoutId: 'a' }] } } };
      }
      return undefined;
    });
    await useTransport(wire);
    button('Browse changes').click();
    await vi.waitFor(() => expect(review.state.mode).toBe('seek'));
    expect([review.state.from, review.state.to]).toEqual([10, 16]);
    expect(target.textContent).toContain('1 unavailable capture');
    expect(target.textContent).not.toContain('No recorded changes in the selected repositories');
    expect(button('Start range here').disabled).toBe(false);
    button('Start range here').click();
    await vi.waitFor(() => expect(review.state.mode).toBe('range'));
    button('Start at baseline').click();
    await vi.waitFor(() => expect([review.state.from, review.state.to]).toEqual([10, 16]));
  });

  it('reports an unknown delta even when both captures are available', async () => {
    const source = history();
    const [baseline, first] = source.points;
    const unknown = { ...first, deltas: { ...first.deltas, a: { kind: 'unavailable' as const, checkoutId: 'a' } } };
    const recorded = { ...source, scope: source.scope.slice(0, 1), points: [baseline, unknown] };
    await useTransport(transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: recorded } } : undefined)));
    expect(target.textContent).toContain('Some timeline changes are unknown');
    button('Browse changes').click();
    await vi.waitFor(() => expect(review.state.mode).toBe('seek'));
    expect(target.textContent).toContain('Some timeline changes are unknown');
    expect(target.textContent).not.toContain('No recorded changes in the selected repositories');
  });

  it('keeps trailing capture gaps visible while browsing earlier changes', async () => {
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    expect(target.textContent).toContain('2 unavailable captures');
  });

  it('reports unavailable and partial totals without presenting unknown values as zero', async () => {
    const wire = transport((command) => {
      if (command.type !== 'compare_change_history') {
        return undefined;
      }
      return {
        id: 'comparison',
        success: true,
        data: {
          comparison: {
            from: command.from,
            to: command.to,
            repositories: command.repoIds.map((checkoutId) =>
              checkoutId === 'a'
                ? { kind: 'unavailable', checkoutId }
                : {
                    kind: 'available',
                    checkoutId,
                    files: [{ key: 'file', path: 'file.txt', status: 'added', content: 'text', added: 1, removed: 0 }],
                    summary: counts(1),
                    incomplete: false,
                  },
            ),
          },
        },
      };
    });
    await useTransport(wire);
    expect(target.textContent?.replaceAll(/\s+/g, ' ')).toContain('1 known changed file');
    expect(target.textContent).toContain('+1?');
    expect(target.textContent).toContain('−0?');
    expect(target.textContent).toContain('Some captures unavailable');
    await review.setRepositories(['a']);
    await tick();
    const statistics = target.querySelector('[aria-label="Comparison statistics"]')!;
    expect(statistics.textContent).toContain('File count unavailable');
    expect(statistics.textContent).not.toContain('0 changed files');
    expect(statistics.textContent).not.toContain('+0');
    expect(statistics.textContent).not.toContain('−0');
  });

  it('marks a timeline annotation partial when a selected checkout has an unknown delta', async () => {
    const source = history();
    const [baseline, first] = source.points;
    const changed = { ...first, availability: { ...first.availability, b: 'unavailable' }, deltas: { ...first.deltas, b: { kind: 'unavailable' as const, checkoutId: 'b' } } };
    await useTransport(
      transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: { ...source, points: [baseline, changed] } } } : undefined)),
    );
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 1'));
    const marker = target.querySelector<HTMLButtonElement>('button[aria-label^="Change 1 ·"]');
    expect(marker?.textContent).toContain('1 known file');
    expect(marker?.textContent).toContain('+1?');
    expect(marker?.textContent).toContain('−0?');
  });

  it('identifies checkout, status, and the old path for timeline files', async () => {
    const wire = transport((command) => {
      if (command.type !== 'compare_change_history') {
        return undefined;
      }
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
              summary: counts(1),
              incomplete: false,
              files: [
                checkoutId === 'a'
                  ? { key: 'a', path: 'README.md', status: 'added', content: 'binary', added: null, removed: null }
                  : { key: 'b', path: 'README.md', oldPath: 'old.md', status: 'renamed', content: 'binary', added: null, removed: null },
              ],
            })),
          },
        },
      };
    });
    await useTransport(wire);
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    const a = [...target.querySelectorAll('section')].find((section) => section.querySelector('h3')?.textContent === 'A');
    const b = [...target.querySelectorAll('section')].find((section) => section.querySelector('h3')?.textContent === 'B');
    expect(a?.textContent).toContain('README.md');
    expect(a?.textContent).toContain('added');
    expect(b?.textContent).toContain('README.md');
    expect(b?.textContent).toContain('renamed');
    expect(b?.textContent).toContain('old.md');
  });

  it('identifies an available checkout whose previous state cannot match the seek boundary', async () => {
    const source = history();
    const [baseline, first, second, third, fourth, fifth] = source.points;
    const available = (checkoutId: string, files: number, incomplete = false) => ({ kind: 'available' as const, checkoutId, summary: counts(files), incomplete });
    const unavailable = (checkoutId: string) => ({ kind: 'unavailable' as const, checkoutId });
    const points = [
      baseline,
      { ...first, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: available('b', 1) } },
      { ...second, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 0, true), b: available('b', 0) } },
      { ...third, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 0), b: available('b', 0) } },
      { ...fourth, availability: { a: 'unavailable', b: 'available' }, deltas: { a: unavailable('a'), b: unavailable('b') } },
      { ...fifth, availability: { a: 'available', b: 'available' }, deltas: { a: available('a', 1, true), b: available('b', 1) } },
    ];
    const wire = transport((command) => (command.type === 'get_change_history' ? { id: 'history', success: true, data: { history: { ...source, points } } } : undefined));
    await useTransport(wire);
    await review.explore();
    await review.seek(15);
    await tick();
    expect(target.textContent?.replaceAll(/\s+/g, ' ')).toContain('1 known changed file');
    expect(target.textContent).toContain('Some changes lack a comparable prior capture');
    expect(target.textContent).toContain('No comparable prior capture for this change');
    expect(wire.commands.findLast((command) => command.type === 'compare_change_history')).toMatchObject({ from: 12, to: 15, repoIds: ['a'] });
  });

  it('labels a filtered-out pin by its capture, not as latest', async () => {
    await review.setRepositories(['a']);
    await review.explore();
    await review.pinRange();
    await review.setRepositories(['b']);
    await tick();
    expect([review.state.from, review.state.to]).toEqual([11, 11]);
    expect(target.textContent).toContain('Pinned capture 11');
    expect(target.textContent).not.toContain('Pinned latest');
  });

  it('restores the original change when a mobile seek is cancelled', async () => {
    button('Browse changes').click();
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

  it('returns to all session changes without closing the timeline', async () => {
    button('Browse changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Change 1 of 5'));
    button('All session changes').click();
    await vi.waitFor(() => expect(target.textContent).toContain('Changed files'));
    expect(target.textContent).toContain('Session start → latest snapshot');
    expect(target.querySelector('[aria-label="Change timeline"]')).not.toBeNull();
  });

  it('seeks, pins a reverse range, moves each endpoint, and returns to browsing', async () => {
    button('Browse changes').click();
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
