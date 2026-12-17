import { isInlineVisual } from '@pimote/shared';
import type { InlineVisual } from '@pimote/shared';
import { mount, unmount } from 'svelte';
import NativeVisual from '../components/NativeVisual.svelte';
import { parsePatchDocument } from '../change-history/patch.js';
import Diff from './Diff.svelte';
import VisualReference from './VisualReference.svelte';
import { mountMap, mountTimeline } from './cards.js';
import { mountMermaid } from './mermaid.js';
import { mountInteractive } from './interactive/mount.js';
import type { InteractionContext } from './interactive/mount.js';
import { liveView, parseObject } from './live-view.svelte.js';
import type { LiveView } from './live-view.svelte.js';

export type ResolveVisual = (ref: string) => InlineVisual | undefined;
type Block = (host: HTMLElement, source: string, resolve?: ResolveVisual) => LiveView | undefined;

function visual(metrics: boolean): Block {
  const show = liveView<InlineVisual>(
    (source) => {
      const data = parseObject(source);
      const spec = metrics ? { type: 'metrics', ...data } : data;
      return isInlineVisual(spec) && (!metrics || spec.type === 'metrics') ? spec : undefined;
    },
    (target, read) =>
      mount(NativeVisual, {
        target,
        props: {
          get visual() {
            return read();
          },
        },
      }),
  );
  return (target, source, resolve) => {
    const chart = show(target, source);
    if (chart || !resolve) {
      return chart;
    }
    const data = parseObject(source);
    if (!data || !('ref' in data) || typeof data.ref !== 'string' || !/^[a-f0-9]{12}$/.test(data.ref) || Object.keys(data).length !== 1) {
      return;
    }
    const view = mount(VisualReference, { target, props: { ref: data.ref, resolve } });
    return { update: (next) => next.trim() === source.trim(), dispose: () => void unmount(view) };
  };
}

const mountDiff = liveView(
  (source) => {
    if ((source.match(/^\+\+\+ /gm)?.length ?? 0) > 1) {
      return;
    }
    const { hunks } = parsePatchDocument(source);
    if (!hunks.length || hunks.some((hunk) => !hunk.lines.length)) {
      return;
    }
    // The history parser tolerates stray lines; never hide them in an authored diff.
    const body = source.slice(source.indexOf(hunks[0].header)).replace(/\n$/, '').split('\n');
    const shown = hunks.reduce((count, hunk) => count + 1 + hunk.lines.length + hunk.lines.filter((line) => line.noNewline).length, 0);
    if (shown !== body.length) {
      return;
    }
    return source;
  },
  (target, read) =>
    mount(Diff, {
      target,
      props: {
        get source() {
          return read();
        },
      },
    }),
);

const blocks = new Map<string, Block>([
  ['chart', visual(false)],
  ['metrics', visual(true)],
  ['timeline', mountTimeline],
  ['map', mountMap],
  ['diff', mountDiff],
]);

const MAX_BLOCK_LENGTH = 128 * 1024;

// Only close the outer array and object after a complete record. Never guess
// partial values, and always validate the original source on fence close.
function previewRecord(source: string): string | undefined {
  const end = source.lastIndexOf('}');
  if (end < 0) {
    return;
  }
  const prefix = source.slice(0, end + 1);
  return parseObject(prefix) ? prefix : prefix + ']}';
}

export function richBlocks(resolve?: ResolveVisual, interaction: InteractionContext = {}) {
  let ordinal = 0;
  return (language: string, wrapper: HTMLElement) => {
    const block = blocks.get(language);
    if (language === 'interactive' && ordinal >= 6) {
      return;
    }
    if (!block && language !== 'mermaid' && language !== 'interactive') {
      return;
    }
    if (language === 'mermaid') {
      wrapper.classList.add('diagram-source');
    } else if (language !== 'diff') {
      wrapper.dataset.pendingVisual = language;
    }
    const host = wrapper.ownerDocument.createElement('div');
    host.className = 'rich-block';
    let view: LiveView | undefined;
    let last = '';
    let checked = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    function discard() {
      clearTimeout(pending);
      view?.dispose();
      view = undefined;
      host.remove();
      wrapper.hidden = false;
      delete wrapper.dataset.pendingVisual;
      wrapper.classList.remove('diagram-source', 'patch-header');
    }
    function render(source: string) {
      if (source === last && view) {
        return true;
      }
      if (view) {
        if (!view.update(source)) {
          return false;
        }
      } else {
        view = block?.(host, source, resolve);
        if (!view) {
          return false;
        }
        wrapper.before(host);
        wrapper.hidden = true;
      }
      last = source;
      return true;
    }
    return {
      host,
      preview(read: () => string) {
        if (!block || pending !== undefined) {
          return;
        }
        function refresh() {
          pending = undefined;
          const source = read();
          if (source.length > MAX_BLOCK_LENGTH) {
            discard();
            return;
          }
          if (language === 'diff') {
            if (!view && /^(?:diff --git |--- |@@ )/.test(source)) {
              wrapper.classList.add('patch-header');
            }
            render(source);
          } else if (source.indexOf('}', checked) !== -1) {
            const candidate = previewRecord(source);
            if (candidate) {
              render(candidate);
            }
          }
          checked = source.length;
        }
        // Bound revalidation and layout work for long patches and series.
        if (checked > 4096) {
          pending = setTimeout(refresh, 100);
        } else {
          refresh();
        }
      },
      finish(source: string) {
        clearTimeout(pending);
        if (language === 'mermaid' || language === 'interactive') {
          const dispose = language === 'mermaid' ? mountMermaid(host, source) : mountInteractive(host, source, ordinal++, interaction);
          if (dispose) {
            wrapper.before(host);
            return dispose;
          }
        } else if (source.length <= MAX_BLOCK_LENGTH && render(source)) {
          return view?.dispose;
        }
        discard();
        return undefined;
      },
      discard,
    };
  };
}
