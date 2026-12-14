import { isInlineVisual } from '@pimote/shared';
import type { InlineVisual } from '@pimote/shared';
import { mount, unmount } from 'svelte';
import NativeVisual from '../components/NativeVisual.svelte';
import { parsePatchDocument } from '../change-history/patch.js';
import Diff from './Diff.svelte';
import VisualReference from './VisualReference.svelte';
import { mountComparison, mountMap, mountTimeline } from './cards.js';
import { mountMermaid } from './mermaid.js';

export type ResolveVisual = (ref: string) => InlineVisual | undefined;
type Block = (host: HTMLElement, source: string, resolve?: ResolveVisual) => (() => void) | undefined;

function visual(metrics: boolean): Block {
  return (target, source, resolve) => {
    let data: unknown;
    try {
      data = JSON.parse(source);
    } catch {
      return;
    }
    if (!data || typeof data !== 'object' || Array.isArray(data)) {
      return;
    }
    if ('ref' in data) {
      if (!resolve || typeof data.ref !== 'string' || !/^[a-f0-9]{12}$/.test(data.ref) || Object.keys(data).length !== 1) {
        return;
      }
      const view = mount(VisualReference, { target, props: { ref: data.ref, resolve } });
      return () => void unmount(view);
    }
    const spec = metrics ? { type: 'metrics', ...data } : data;
    if (!isInlineVisual(spec) || (metrics && spec.type !== 'metrics')) {
      return;
    }
    const view = mount(NativeVisual, { target, props: { visual: spec } });
    return () => void unmount(view);
  };
}

const mountDiff: Block = (target, source) => {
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
  const view = mount(Diff, { target, props: { source } });
  return () => void unmount(view);
};

const blocks = new Map<string, Block>([
  ['chart', visual(false)],
  ['metrics', visual(true)],
  ['timeline', mountTimeline],
  ['comparison', mountComparison],
  ['map', mountMap],
  ['mermaid', mountMermaid],
  ['diff', mountDiff],
]);

export function richBlocks(resolve?: ResolveVisual) {
  return (language: string) => {
    const block = blocks.get(language);
    if (!block) {
      return;
    }
    return (host: HTMLElement, source: string) => {
      if (source.length > 128 * 1024) {
        return;
      }
      return block(host, source, resolve);
    };
  };
}
