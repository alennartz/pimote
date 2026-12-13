import type { ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { arr, num, obj, oneOf, opt, str, union } from '@earendil-works/pi-schema';
import { isInlineVisual } from '../../shared/dist/index.js';
import { toolObject } from './tool-parameters.js';

export const inlineVisualExtension: ExtensionFactory = (pi) => {
  pi.registerTool({
    name: 'pimote_render',
    label: 'Show inline visual',
    exposure: 'model-only',
    promptSnippet: 'Show a native chart or metric cards directly in chat.',
    promptGuidelines: [
      'For any numerical data, always use pimote_render rather than listing figures in prose: bars for comparisons, lines for trends, and metric cards for individual values.',
      'For visual answers, prefer pimote_render over a standalone report.',
      'After pimote_render, explain the takeaway briefly without repeating every value.',
    ],
    description: 'Display one native visual in the transcript without files, HTML, or navigation. Returns a confirmation.',
    parameters: toolObject({
      type: oneOf(['bar', 'line', 'metrics'], { description: 'Bar compares categories, line plots an ordered series at equal intervals, metrics shows individual cards.' }),
      title: str({ minLength: 1, maxLength: 100, description: 'Short heading for the visual.' }),
      unit: opt(str({ minLength: 1, maxLength: 16, description: 'Common suffix for numeric values, e.g. ms or %; omitted by default.' })),
      items: arr(
        obj({
          label: str({ minLength: 1, maxLength: 48, description: 'Category, time point, or metric name.' }),
          value: union([num(), str({ minLength: 1, maxLength: 48 })], { description: 'Numeric chart value or number or short text for a metric.' }),
          delta: opt(str({ minLength: 1, maxLength: 32, description: 'Optional change shown below a metric, e.g. +8% this week; metrics only.' })),
        }),
        { minItems: 1, maxItems: 24, description: 'Display order: 1–6 metrics, 1–24 bars, or 2–24 line points.' },
      ),
    }),
    execute: async (_id, input) => {
      if (!isInlineVisual(input)) {
        throw new Error('Use nonblank labels and text, 1–6 metrics or numeric values for 1–24 bars or 2–24 line points. Only metrics accept delta.');
      }
      return { content: [{ type: 'text', text: 'Visual shown in chat.' }], details: input };
    },
  });
};
