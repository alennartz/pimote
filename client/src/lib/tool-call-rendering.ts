import type { PimoteImageContent, QuestionTranscript } from '@pimote/shared';
import { createBashCommandStreamer } from './bash-content.js';
import { createCodemodeCodeStreamer } from './codemode-content.js';
import { createEditDiffStreamer } from './edit-diff.js';
import type { EditEntry } from './edit-diff.js';
import { imageFromToolData } from './image-content.js';
import { createWriteContentStreamer } from './write-content.js';

export function isFileTool(name: string): boolean {
  return name === 'read' || name === 'write' || name === 'edit';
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
