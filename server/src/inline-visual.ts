import { createHash } from 'node:crypto';
import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { arr, bool, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import type { StaticObject } from '@earendil-works/pi-schema';
import { readVisualItems, visualSource } from './inline-visual-source.js';
import { MAX_LINE_POINTS, isInlineVisual } from '../../shared/dist/index.js';
import { toolObject } from './tool-parameters.js';

const fields = {
  type: oneOf(['bar', 'line', 'metrics'], { description: 'Bar compares categories, line plots an ordered series at equal intervals, metrics shows individual cards.' }),
  title: str({ minLength: 1, maxLength: 100, description: 'Short heading for the visual.' }),
  unit: opt(str({ minLength: 1, maxLength: 16, description: 'Common suffix for numeric values, e.g. ms or %; omitted by default.' })),
  source: opt(visualSource),
  items: opt(
    arr(
      obj({
        label: str({ minLength: 1, maxLength: 48, description: 'Category, time point, or metric name.' }),
        value: union([num(), str({ minLength: 1, maxLength: 48 })], { description: 'Numeric chart value or number or short text for a metric.' }),
        delta: opt(str({ minLength: 1, maxLength: 32, description: 'Optional change shown below a metric, e.g. +8% this week; metrics only.' })),
      }),
      { minItems: 1, maxItems: MAX_LINE_POINTS, description: `Inline data instead of source; both modes support 1–6 metrics, 1–24 bars, or 2–${MAX_LINE_POINTS} line points.` },
    ),
  ),
};

export async function resolveVisual({ source, items, ...visual }: StaticObject<typeof fields>, cwd: string, signal?: AbortSignal) {
  if (!!source === !!items) {
    throw new Error('Provide exactly one of items or source.');
  }
  const details = { ...visual, items: source ? await readVisualItems(source, cwd, visual.type === 'metrics', signal) : items };
  if (!isInlineVisual(details)) {
    throw new Error(`Use nonblank labels and text, 1–6 metrics or numeric values for 1–24 bars or 2–${MAX_LINE_POINTS} line points. Only metrics accept delta.`);
  }
  return details;
}

export const inlineVisualExtension: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: 'pimote_render',
    label: 'Show inline visual',
    exposure: 'model-only',
    promptSnippet: 'Show a native chart or metric cards directly in chat.',
    promptGuidelines: [
      'For equations, write LaTeX directly in Markdown instead of using pimote_render or code fences: use $...$ for inline math and $$ on separate lines around display equations.',
      'For numerical data, weave fenced Markdown blocks directly into your answer and explain the takeaway: chart for comparisons or trends, metrics for individual values. Use pimote_render items JSON (type, title, optional unit, items); type defaults to metrics in a metrics fence.',
      'For existing or generated data, call pimote_render with source and embed:true, then paste the returned JSON unchanged in a chart fence rather than transcribing rows.',
      'Use standard Markdown tables for side-by-side comparisons. For timelines or locations, use named Markdown fences containing JSON: timeline {"events":[{"date":"May","title":"Launch","description":"Optional"}]}, map {"markers":[{"label":"London","lat":51.5,"lon":-0.1}]}. Each accepts a title.',
      'For diagrams use a mermaid fence; for a single-file unified patch use a diff fence including @@ hunk headers. For data visualizations, prefer native blocks over standalone reports.',
      'For what-if comparisons or editable plans, read delivery.md in <pimote-docs> before using an `interactive` Markdown fence instead of pimote_render.',
    ],
    description:
      'Snapshot one native visual from either items or source, never both. By default it appears at the tool call. With embed:true, put the returned JSON in a chart fence in your answer instead. The transcript saves the selected data in row order, not a live file link.',
    parameters: toolObject({
      ...fields,
      embed: opt(bool({ description: 'Return a reference for a chart fence instead of displaying the visual here.' })),
    }),
    execute: async (_id, { embed, ...input }, signal, _update, ctx) => {
      const details = await resolveVisual(input, ctx.cwd, signal);
      if (embed) {
        const ref = createHash('sha256').update(JSON.stringify(details)).digest('hex').slice(0, 12);
        return { content: [{ type: 'text', text: JSON.stringify({ ref }) }], details: { ref, visual: details } };
      }
      return { content: [{ type: 'text', text: 'Visual shown in chat.' }], details };
    },
  });
};
