import type { PimoteImageContent, QuestionTranscript } from '@pimote/shared';
import { createBashCommandStreamer, extractBashCommand } from './bash-content.js';
import { createCodemodeCodeStreamer, extractCodemodeCode } from './codemode-content.js';
import { createEditDiffStreamer } from './edit-diff.js';
import type { EditEntry } from './edit-diff.js';
import { imageFromToolData } from './image-content.js';
import { createWriteContentStreamer, extractWriteContent } from './write-content.js';

const CODEMODE_OUTPUT_HEADER = /^Script (?:completed|failed)\nWall time \d+\.\d seconds\nOutput:\n\n?/;

export function isFileTool(name: string): boolean {
  return name === 'read' || name === 'write' || name === 'edit';
}

export function formatToolValue(value: unknown): string {
  if (value === undefined || value === null) {
    return '';
  }
  if (typeof value === 'string') {
    return value;
  }
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return String(value);
  }
}

export function formatToolReadBounds(args: unknown): string {
  if (!args || typeof args !== 'object') {
    return '';
  }
  const offset = 'offset' in args && args.offset !== null && args.offset !== undefined ? `Offset ${args.offset}` : '';
  const limit = 'limit' in args && args.limit !== null && args.limit !== undefined ? `Limit ${args.limit}` : '';
  return [offset, limit].filter(Boolean).join(' · ');
}

export function formatToolResultText({
  name,
  result,
  data,
  images = [],
  failed = false,
  inProgress = false,
}: {
  name: string;
  result?: unknown;
  data?: unknown;
  images?: ReadonlyArray<PimoteImageContent>;
  failed?: boolean;
  inProgress?: boolean;
}): string {
  if (name === 'codemode') {
    if (typeof result === 'string' && !inProgress) {
      return result.replace(CODEMODE_OUTPUT_HEADER, '');
    }
    return formatToolValue(result);
  }
  if (isFileTool(name) && !failed) {
    const text = formatToolValue(result);
    if (name === 'read' && images.length && text.startsWith('Read image file [')) {
      return '';
    }
    if (name === 'write' && /^Successfully wrote (?:\d+ bytes? )?to .+$/.test(text)) {
      return '';
    }
    if (name === 'edit' && /^Successfully replaced (?:text|\d+ block\(s\)) in .+$/.test(text)) {
      return '';
    }
    return text;
  }
  return formatToolValue(result === undefined && typeof data !== 'string' ? data : result);
}

export function hasToolCallBody({
  name,
  args,
  argumentText = '',
  streaming = false,
  inProgress = false,
  failed = false,
  hasCalls = false,
  result,
  data,
  images = [],
}: {
  name: string;
  args?: unknown;
  argumentText?: string;
  streaming?: boolean;
  inProgress?: boolean;
  failed?: boolean;
  hasCalls?: boolean;
  result?: unknown;
  data?: unknown;
  images?: ReadonlyArray<PimoteImageContent>;
}): boolean {
  if (images.length > 0 || formatToolResultText({ name, result, data, images, failed, inProgress })) {
    return true;
  }
  if (name === 'codemode') {
    return Boolean(streaming || hasCalls || extractCodemodeCode(args) || args || argumentText);
  }
  if (name === 'write') {
    return Boolean(argumentText || extractWriteContent(args) || args);
  }
  if (name === 'bash') {
    return Boolean(argumentText || extractBashCommand(args) || args);
  }
  if (name === 'read') {
    return Boolean(formatToolReadBounds(args));
  }
  const fileTool = isFileTool(name);
  const generic = !fileTool && name !== 'bash' && name !== 'codemode';
  const argsText = streaming && !args ? argumentText : formatToolValue(args);
  if (name === 'edit') {
    const hasEdits =
      !!args &&
      typeof args === 'object' &&
      'edits' in args &&
      Array.isArray(args.edits) &&
      args.edits.some(
        (entry: unknown) =>
          !!entry && typeof entry === 'object' && 'oldText' in entry && typeof entry.oldText === 'string' && 'newText' in entry && typeof entry.newText === 'string',
      );
    return Boolean(argumentText || hasEdits || argsText);
  }
  return Boolean(argsText) && !(generic && /^\s*\{\s*\}\s*$/.test(argsText));
}

type Draft = string | ReadonlyArray<EditEntry>;
type DraftStream = { write: (delta: string) => void; dispose: () => void; snapshot: () => Draft };

function draftStream(stream: Omit<DraftStream, 'snapshot'>, snapshot: DraftStream['snapshot']): DraftStream {
  return { write: stream.write, dispose: stream.dispose, snapshot };
}

export function createToolDraftStream(name: string): DraftStream | undefined {
  switch (name) {
    case 'edit': {
      const stream = createEditDiffStreamer();
      return draftStream(stream, () => stream.entries.map((entry) => ({ ...entry })));
    }
    case 'write': {
      const stream = createWriteContentStreamer();
      return draftStream(stream, () => stream.content);
    }
    case 'codemode': {
      const stream = createCodemodeCodeStreamer();
      return draftStream(stream, () => stream.code);
    }
    case 'bash': {
      const stream = createBashCommandStreamer();
      return draftStream(stream, () => stream.command);
    }
  }
}

export function toolResultImages(name: string, images: ReadonlyArray<PimoteImageContent> | undefined, data?: unknown): ReadonlyArray<PimoteImageContent> {
  if (images?.length) {
    return images;
  }
  const image = name === 'read' ? imageFromToolData(data) : undefined;
  return image ? [image] : [];
}

function isObject(value: unknown): value is object {
  return value !== null && typeof value === 'object';
}

function hasOptionalNote(value: unknown): boolean {
  return isObject(value) && (!('note' in value) || value.note === undefined || typeof value.note === 'string');
}

function isQuestionAnswer(value: unknown): value is { answer: string; optionIndex?: number } {
  return (
    isObject(value) &&
    'answer' in value &&
    typeof value.answer === 'string' &&
    (!('optionIndex' in value) || value.optionIndex === undefined || Number.isInteger(value.optionIndex))
  );
}

function isQuestionOutcome(outcome: unknown): outcome is QuestionTranscript['outcome'] {
  if (!isObject(outcome) || !('kind' in outcome)) {
    return false;
  }
  switch (outcome.kind) {
    case 'cancelled':
      return true;
    case 'solo':
      return isQuestionAnswer(outcome) && hasOptionalNote(outcome);
    case 'shared':
      return (
        'choices' in outcome &&
        Array.isArray(outcome.choices) &&
        outcome.choices.length > 0 &&
        outcome.choices.every(
          (choice: unknown) =>
            isQuestionAnswer(choice) &&
            'votes' in choice &&
            Array.isArray(choice.votes) &&
            choice.votes.length > 0 &&
            choice.votes.every((vote: unknown) => isObject(vote) && 'username' in vote && typeof vote.username === 'string' && hasOptionalNote(vote)),
        )
      );
    default:
      return false;
  }
}

export interface QuestionOption {
  label: string;
  description?: string;
}

interface QuestionPrompt {
  title: string;
  options: ReadonlyArray<QuestionOption>;
}

function isQuestionOption(option: unknown): option is QuestionOption {
  return (
    isObject(option) &&
    'label' in option &&
    typeof option.label === 'string' &&
    (!('description' in option) || option.description === undefined || typeof option.description === 'string')
  );
}

export function askUserPromptFromArgs(args: unknown): QuestionPrompt | undefined {
  if (!isObject(args) || !('title' in args) || typeof args.title !== 'string') {
    return undefined;
  }
  const options = 'options' in args && Array.isArray(args.options) ? args.options.filter(isQuestionOption) : [];
  return { title: args.title, options };
}

function legacyVotes(text: string, options: ReadonlyArray<QuestionOption>): QuestionTranscript['outcome'] | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!isObject(parsed) || !('result' in parsed) || !Array.isArray(parsed.result) || !parsed.result.length) {
    return undefined;
  }

  const choices = [];
  for (const group of parsed.result as Array<unknown>) {
    if (!isObject(group) || !('choice' in group) || typeof group.choice !== 'string' || !('votes' in group) || !Array.isArray(group.votes)) {
      return undefined;
    }
    if (!group.votes.length || !('count' in group) || group.count !== group.votes.length) {
      return undefined;
    }
    const optionIndex = 'optionIndex' in group ? group.optionIndex : undefined;
    if (optionIndex !== undefined && (typeof optionIndex !== 'number' || !Number.isInteger(optionIndex))) {
      return undefined;
    }
    const answer = optionIndex === undefined ? group.choice : (options[optionIndex]?.label ?? group.choice);
    const votes = [];
    for (const vote of group.votes as Array<unknown>) {
      if (!isObject(vote) || !('username' in vote) || typeof vote.username !== 'string') {
        return undefined;
      }
      const note = 'annotation' in vote ? vote.annotation : undefined;
      if (note !== undefined && typeof note !== 'string') {
        return undefined;
      }
      votes.push({ username: vote.username, note });
    }
    choices.push({ answer, optionIndex, votes });
  }
  return { kind: 'shared', choices };
}

export function legacyAskUserOutcome(result: unknown, data: unknown, options: ReadonlyArray<QuestionOption>): QuestionTranscript['outcome'] | undefined {
  if (isObject(data) && 'cancelled' in data && data.cancelled === true) {
    return { kind: 'cancelled' };
  }
  if (typeof result !== 'string' || !result.trim()) {
    return undefined;
  }
  if (result.trimStart().startsWith('{')) {
    const votes = legacyVotes(result, options);
    if (votes) {
      return votes;
    }
  }
  for (const [index, option] of options.entries()) {
    const display = `${index + 1}. ${option.label}${option.description ? ` — ${option.description}` : ''}`;
    if (result === display) {
      return { kind: 'solo', answer: option.label, optionIndex: index };
    }
    const prefix = `${display}\nAnnotation: `;
    if (result.startsWith(prefix)) {
      return { kind: 'solo', answer: option.label, optionIndex: index, note: result.slice(prefix.length) };
    }
  }
  return { kind: 'solo', answer: result };
}

export function questionFromToolData(data: unknown): QuestionTranscript | undefined {
  if (!isObject(data) || !('question' in data) || !isObject(data.question)) {
    return undefined;
  }
  const { question } = data;
  if ('title' in question && typeof question.title === 'string' && 'outcome' in question && isQuestionOutcome(question.outcome)) {
    return { title: question.title, outcome: question.outcome };
  }
}

export function formatToolDuration(ms: number, unitSpace: '' | ' ' = ''): string {
  if (ms < 1000) {
    return `${(ms / 1000).toFixed(1)}${unitSpace}s`;
  }
  const seconds = Math.round(ms / 1000);
  if (seconds < 60) {
    return `${seconds}${unitSpace}s`;
  }
  return `${Math.floor(seconds / 60)}${unitSpace}m ${String(seconds % 60).padStart(2, '0')}${unitSpace}s`;
}

export function formatCompactToolDuration(ms: number): string {
  return ms < 1000 ? `${Math.round(ms)} ms` : formatToolDuration(ms, ' ');
}
