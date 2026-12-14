import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { arr, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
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
      'For any numerical data, always use pimote_render rather than listing figures in prose: bars for comparisons, lines for trends, and metric cards for individual values.',
      'For data visualizations, prefer pimote_render over a standalone report.',
      'For existing or programmatically generated data, pass a CSV or JSON source to pimote_render instead of transcribing rows.',
      'After pimote_render, explain the takeaway briefly without repeating every value.',
    ],
    description:
      'Display one native visual from either items or source, never both, and return a confirmation. The transcript saves the selected data in row order, not a live file link.',
    parameters: toolObject(fields),
    execute: async (_id, input, signal, _update, ctx) => {
      const details = await resolveVisual(input, ctx.cwd, signal);
      return { content: [{ type: 'text', text: 'Visual shown in chat.' }], details };
    },
  });
};
