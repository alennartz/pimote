import type { DefaultModelConfig } from '@pimote/shared';
import { applyEdits, findNodeAtLocation, getNodeValue, modify, parseTree } from 'jsonc-parser';
import type { Node, ParseError } from 'jsonc-parser';
import { isObject } from '#lib/wire-guards.js';
import { settingsSections } from './fields.js';
import type { GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
import type { Field, Scalar } from './fields.js';

export type SettingValue = Scalar | Array<string> | undefined;
export interface Setting {
  field: Field;
  value: SettingValue;
  unsupported: boolean;
  error?: string;
}

function hasDuplicateKeys(node: Node): boolean {
  const children = node.children ?? [];
  if (node.type === 'object' && new Set(children.map((child) => String(child.children?.[0].value))).size !== children.length) {
    return true;
  }
  return children.some(hasDuplicateKeys);
}

function parse(source: string) {
  const errors: Array<ParseError> = [];
  const root = parseTree(source, errors, { disallowComments: true });
  if (errors.length) {
    const line = source.slice(0, errors[0].offset).split('\n').length;
    return { error: `Invalid JSON on line ${line}. Fix it to use the form.` };
  }
  if (root?.type !== 'object') {
    return { error: 'Settings must be a JSON object.' };
  }
  if (hasDuplicateKeys(root)) {
    return { error: 'Remove duplicate keys to use the form.' };
  }
  return { root };
}

function modelReference(value: unknown): string | undefined {
  if (!isObject(value) || Object.keys(value).length !== 2 || !('provider' in value) || !('modelId' in value)) {
    return;
  }
  if (typeof value.provider === 'string' && typeof value.modelId === 'string') {
    return `${value.provider}/${value.modelId}`;
  }
}

function fieldValue(field: Field, value: unknown): SettingValue {
  switch (field.type) {
    case 'switch':
      return typeof value === 'boolean' ? value : undefined;
    case 'choice':
      return field.options.find((option) => option.value === value)?.value;
    case 'number':
      if (value === 'disabled' && (field.key === 'httpIdleTimeoutMs' || field.key === 'websocketConnectTimeoutMs')) {
        return 0;
      }
      return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
    case 'list':
      return Array.isArray(value) && value.every((item) => typeof item === 'string') ? value : undefined;
    case 'modelRef':
      return typeof value === 'string' ? value : modelReference(value);
    default:
      return typeof value === 'string' ? value : undefined;
  }
}

function fieldError(field: Field, value: SettingValue): string | undefined {
  if (field.key === 'roots' && (!Array.isArray(value) || value.length === 0)) {
    return 'Add at least one scan root.';
  }
  if (Array.isArray(value) && value.some((item) => !item.trim())) {
    return 'Fill in or remove empty entries.';
  }
  if (field.key === 'conversationDoneCriteria' && typeof value === 'string' && !value.trim()) {
    return 'Enter criteria or reset to the default.';
  }
  if (field.type === 'number' && typeof value === 'number' && (!Number.isSafeInteger(value) || value < field.min || (field.max !== undefined && value > field.max))) {
    return field.max !== undefined ? `Use a whole number from ${field.min} to ${field.max}.` : `Use a whole number of ${field.min} or more.`;
  }
}

function readSetting(root: Node, field: Field): Setting {
  let node: Node | undefined = root;
  for (const key of field.key.split('.')) {
    if (!node) {
      break;
    }
    if (node.type !== 'object') {
      return { field, value: undefined, unsupported: true };
    }
    node = findNodeAtLocation(node, [key]);
  }
  const value = node && fieldValue(field, getNodeValue(node));
  const unsupported = !!node && value === undefined;
  return { field, value, unsupported, error: unsupported ? undefined : fieldError(field, value) };
}

export function readSettings(kind: keyof typeof settingsSections, source: string) {
  const { root, error } = parse(source);
  const sections = root ? settingsSections[kind].map(({ title, icon, fields }) => ({ title, icon, settings: fields.map((field) => readSetting(root, field)) })) : [];
  const invalid = sections.flatMap((section) => section.settings).find((setting) => setting.error);
  return { sections, error, validation: invalid ? `${invalid.field.label}: ${invalid.error}` : undefined };
}

export function configurationDocuments(files: GlobalSettingsStore['configurationFiles']) {
  return files
    .filter((file) => file.loaded)
    .map((file) => ({
      file,
      ...readSettings(file.kind, !file.exists && !file.dirty ? '{}' : file.draft),
    }));
}

export function matchesSearch(query: string, text: string) {
  const haystack = text.toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

export function matchesField(query: string, title: string, field: Field) {
  return matchesSearch(query, `${title} ${field.key} ${field.label} ${field.hint}`);
}

export function matchesConfiguration(query: string) {
  return Object.values(settingsSections).some((sections) => sections.some(({ title, fields }) => fields.some((field) => matchesField(query, title, field))));
}

/** Patch just the edited path. Unrelated values (including numbers beyond JS precision) stay in the source. */
export function setSetting(draft: string, key: string, value: SettingValue | DefaultModelConfig): string {
  const source = draft || '{}\n';
  const path = key.split('.');
  if (value === undefined) {
    const root = parseTree(source);
    if (!root || !findNodeAtLocation(root, path)) {
      return draft;
    }
    // An empty object can itself enable a feature, notably the Apps gateway.
    while (path.length > 1 && findNodeAtLocation(root, path.slice(0, -1))?.children?.length === 1) {
      path.pop();
    }
  }
  const indent = /\n([ \t]+)"/.exec(source)?.[1] ?? '  ';
  const formattingOptions = { insertSpaces: !indent.includes('\t'), tabSize: indent.length, eol: source.includes('\r\n') ? '\r\n' : '\n' };
  return applyEdits(source, modify(source, path, value, { formattingOptions }));
}
