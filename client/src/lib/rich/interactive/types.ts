import type { Row as Fields } from './formulas.js';

export type Row = Fields & { id: string; label: string; detail?: string };

export type Answer = {
  ids?: Array<string>;
  removed?: Array<string>;
  added?: Array<Row>;
  groups?: Record<string, string>;
  value?: string | number | boolean;
};

export type Control = { name: string; title: string; value: Answer } & (
  | {
      kind: 'pick' | 'order' | 'group';
      rows: Array<Row>;
      style: 'checklist' | 'cards' | 'chips';
      min: number;
      max: number;
      custom: boolean;
      estimate?: string;
      groups: Array<string>;
    }
  | { kind: 'splice'; rows: Array<Row>; options: Array<Row> }
  | { kind: 'range'; min: number; max: number; step: number; unit: string }
  | { kind: 'check' }
  | { kind: 'input'; placeholder: string; multiline: boolean }
);
