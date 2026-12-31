import type { PimoteCommand, TranscriptQuery } from '../../shared/dist/index.js';

function validId(id: unknown): boolean {
  return typeof id === 'string' && id.length > 0 && id.length <= 256;
}

function validIds(ids: unknown, max: number): boolean {
  return Array.isArray(ids) && ids.length <= max && ids.every(validId);
}

function positiveInt(value: number, max: number): boolean {
  return Number.isSafeInteger(value) && value > 0 && value <= max;
}

function validQuery(query: TranscriptQuery): boolean {
  if (
    !query ||
    !positiveInt(query.count, 200) ||
    (query.maxBytes !== undefined && !positiveInt(query.maxBytes, 1024 * 1024)) ||
    (query.leafId !== undefined && !validId(query.leafId)) ||
    (query.knownEntryIds !== undefined && !validIds(query.knownEntryIds, 2048))
  ) {
    return false;
  }
  const anchor = query.anchor;
  switch (anchor?.kind) {
    case 'tail':
      return true;
    case 'previous':
      return validId(anchor.role) && (anchor.entryId === undefined || validId(anchor.entryId));
    case 'before':
    case 'after':
    case 'around':
      return validId(anchor.entryId);
    default:
      return false;
  }
}

export function validateTranscriptRequest(command: Extract<PimoteCommand, { type: 'open_conversation' | 'get_transcript_window' | 'get_entry_content' }>): void {
  if (command.type === 'open_conversation') {
    const attachment = command.transcript;
    if (attachment === undefined) {
      return;
    }
    if (attachment && typeof attachment === 'object' && !Array.isArray(attachment) && (attachment.initial === undefined || validQuery(attachment.initial))) {
      return;
    }
  } else if (validId(command.conversationId)) {
    if (command.type === 'get_transcript_window' && validQuery(command.query)) {
      return;
    }
    if (command.type === 'get_entry_content' && validIds(command.entryIds, 32) && command.entryIds.length && (command.leafId === undefined || validId(command.leafId))) {
      return;
    }
  }
  throw new Error('Invalid transcript request');
}
