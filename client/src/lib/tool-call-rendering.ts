import type { PimoteImageContent, QuestionTranscript } from '@pimote/shared';
import { createBashCommandStreamer } from './bash-content.js';
import { createCodemodeCodeStreamer } from './codemode-content.js';
import { createEditDiffStreamer } from './edit-diff.js';
import type { EditEntry } from './edit-diff.js';
import { imageFromToolData } from './image-content.js';
import { createWriteContentStreamer } from './write-content.js';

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
