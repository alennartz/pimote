import type { PimoteImageContent } from '@pimote/shared';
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
  if (name !== 'read' && name !== 'codemode') {
    return [];
  }
  if (images?.length) {
    return images;
  }
  const image = name === 'read' ? imageFromToolData(data) : undefined;
  return image ? [image] : [];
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
