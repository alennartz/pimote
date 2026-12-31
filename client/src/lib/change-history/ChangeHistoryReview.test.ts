// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import ChangeHistoryReview from './ChangeHistoryReview.svelte';
import { ChangeHistoryReview as ReviewModel } from './review.svelte.js';
import { PatchDraft } from './patch-draft.svelte.js';
import { counts, history, transport } from './fixtures.test-support.js';

let component: ReturnType<typeof mount> | undefined;
let review: ReviewModel;
let target: HTMLDivElement;

beforeEach(async () => {
  const wire = transport();
  review = new ReviewModel(wire.port, { conversationId: 'conversation', historyId: 'root' });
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
  review = new ReviewModel(wire.port, { conversationId: 'conversation', historyId: 'root' });
  await review.setConnectionState(true);
  component = mount(ChangeHistoryReview, { target, props: { review } });
  await tick();
}

function button(name: string): HTMLButtonElement {
  const result = [...target.querySelectorAll('button')].find((item) => item.textContent?.includes(name));
  expect(result).toBeDefined();
  return result!;
}

describe('conversation change review', () => {
  it('opens the recorded summary and shows a selected file patch', async () => {
    expect(target.textContent).toContain('Conversation changes');
    expect(target.textContent).toContain('Changed files');
    expect(target.textContent).toContain('a.txt');
    button('a.txt').click();
    await tick();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
  });

  it('preserves the start of a historical diff when jumping to latest', async () => {
    await review.compareRange(11, 13);
    await tick();
    expect(target.textContent).toContain('Historical diff');
    button('End at latest').click();
    await vi.waitFor(() => expect(target.textContent).toContain('root:11>18:a:file-a'));
    expect(target.textContent).not.toContain('Historical diff');
  });

  it('opens the conversation reply from its pending quote count and lets the user stop replacing a quote', async () => {
    await unmount(component!);
    const feedback = {
      count: 2,
      openReply: vi.fn(),
      canQuote: true,
      draft: new PatchDraft(),
      selectionKey: 'now',
      replacing: { title: 'a.txt · L1', comment: 'Check this', cancel: vi.fn() },
      add: vi.fn(),
    };
    component = mount(ChangeHistoryReview, { target, props: { review, feedback } });
    await tick();
    expect(target.textContent).toContain('Select new lines for a.txt');
    button('Cancel').click();
    expect(feedback.replacing.cancel).toHaveBeenCalledOnce();
    const shortcut = target.querySelector<HTMLButtonElement>('[aria-label="Open reply · 2 pending quotes"]')!;
    expect(shortcut.textContent).toContain('2');
    shortcut.click();
    expect(feedback.openReply).toHaveBeenCalledOnce();
  });

  it('switches diff layouts without changing the selected file or range', async () => {
    await review.explore();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>11:a:file-a'));
    expect(target.querySelector('[aria-label="Unified diff"]')).not.toBeNull();
    button('b.txt').click();
    await vi.waitFor(() => expect(target.textContent).toContain('root:10>11:b:file-b'));
    button('Split').click();
    await tick();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).not.toBeNull();
    expect(button('b.txt').getAttribute('aria-pressed')).toBe('true');
    button('Unified').click();
    await tick();
    expect(target.querySelector('[aria-label="Unified diff"]')).not.toBeNull();
    expect(target.querySelector('[aria-label="Side-by-side diff"]')).toBeNull();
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
      expect(target.querySelector('[aria-label="Diff layout"]')).toBeNull();
      expect(target.querySelector('[role="tablist"]')).toBeNull();
      expect(target.querySelector('[aria-label="Change timeline"]')).not.toBeNull();
      expect(target.textContent).toContain('5 recorded changes');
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
      review = new ReviewModel(transport().port, { conversationId: 'conversation', historyId: 'root' });
      component = mount(ChangeHistoryReview, { target, props: { review } });
      await tick();
      expect(target.textContent).toContain('Loading conversation changes');
      target.querySelector<HTMLElement>('[aria-label="Review details"]')!.click();
      await tick();
      expect(button('Conversation summary').disabled).toBe(true);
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
      button('Conversation summary').click();
      await vi.waitFor(() => {
        expect(review.state.mode).toBe('summary');
        expect(target.textContent).toContain('root:10>18:a:file-a');
      });
      expect(document.activeElement).toBe(details);
    } finally {
      window.matchMedia = previous;
    }
  });

  it('searches and selects files in the mobile sheet and steps through them without reopening it', async () => {
    vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    try {
      await useTransport(transport());
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
      const picker = target.querySelector<HTMLButtonElement>('[aria-label="Select changed file"]')!;
      const previous = target.querySelector<HTMLButtonElement>('[aria-label="Previous file"]')!;
      const next = target.querySelector<HTMLButtonElement>('[aria-label="Next file"]')!;
      expect(previous.disabled).toBe(true);
      expect(picker.textContent).toContain('a.txt');
      const sheet = target.querySelector('dialog')!;
      Object.assign(sheet, {
        showModal(this: HTMLDialogElement) {
          this.open = true;
        },
        close(this: HTMLDialogElement) {
          this.open = false;
          this.dispatchEvent(new Event('close'));
        },
      });

      picker.click();
      await tick();
      expect(sheet.open).toBe(true);
      const search = sheet.querySelector<HTMLInputElement>('[aria-label="Search changed files"]')!;
      search.value = 'B.TXT';
      search.dispatchEvent(new Event('input', { bubbles: true }));
      await tick();
      expect(sheet.querySelector('button[title="a.txt"]')).toBeNull();
      sheet.querySelector<HTMLButtonElement>('button[title="b.txt"]')!.click();
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:b:file-b'));
      expect(sheet.hasAttribute('open')).toBe(false);
      expect(picker.textContent).toContain('b.txt');
      expect(next.disabled).toBe(true);
      previous.click();
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:a:file-a'));
      next.click();
      await vi.waitFor(() => expect(target.textContent).toContain('root:10>18:b:file-b'));
      expect(sheet.hasAttribute('open')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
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
    await review.explore();
    await tick();
    const a = [...target.querySelectorAll('section')].find((section) => section.querySelector('h3')?.textContent === 'A' && !section.querySelector('section'));
    const b = [...target.querySelectorAll('section')].find((section) => section.querySelector('h3')?.textContent === 'B' && !section.querySelector('section'));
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
});
