import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { SessionMessageEntry } from '@earendil-works/pi-coding-agent';
import type { TranscriptQuery, TranscriptWindow } from '../../../shared/dist/index.js';
import { createTranscriptHistory } from '../transcript-history.js';
import type { AgentChat } from './runtime.js';

export type RecordMessage = { id: string; message: AgentMessage };
type Reader = Pick<AgentChat, 'historyPage'>;

function numberOf(id: string) {
  const value = Number(/^agent-entry-([1-9]\d*)$/.exec(id)?.[1]);
  if (!Number.isSafeInteger(value)) {
    throw new Error('Invalid Agent entry id');
  }
  return value;
}

function through(id?: string) {
  return id ? `agent-entry-${numberOf(id) + 1}` : undefined;
}

export function asEntry({ id, message }: RecordMessage, parentId: string | null): SessionMessageEntry {
  return { type: 'message', id, parentId, timestamp: new Date(message.timestamp).toISOString(), message };
}

export function view(entries: Array<SessionMessageEntry>) {
  return createTranscriptHistory(
    {
      getLeafId: () => entries.at(-1)?.id ?? null,
      getEntry: (id) => entries.find((entry) => entry.id === id),
      getBranch: (id) => (id === undefined || id === entries.at(-1)?.id ? entries : entries.slice(0, entries.findIndex((e) => e.id === id) + 1)),
    },
    () => false,
  );
}

// A visible assistant row includes all its tool results. Fetch an extra row on
// either side so the normal transcript projector can compute page boundaries.
export async function readBack(chat: Reader, end: string | undefined, count: number) {
  const records: Array<RecordMessage> = [];
  let before = through(end);
  let rows = 0;
  do {
    const page = await chat.historyPage(before, Math.max(32, count + 1));
    for (let i = page.entries.length - 1; i >= 0; i--) {
      const record = page.entries[i];
      records.push(record);
      if (record.message.role !== 'toolResult' && ++rows > count) {
        return records.reverse();
      }
    }
    before = page.before;
  } while (before);
  return records.reverse();
}

async function appendForward(chat: Reader, records: Array<RecordMessage>, limit: number, leaf?: string) {
  let after = records.at(-1)?.id;
  let rows = 0;
  while (after) {
    const page = await chat.historyPage(through(leaf), Math.max(32, limit + 1), after);
    for (const record of page.entries) {
      records.push(record);
      if (record.message.role !== 'toolResult' && ++rows > limit) {
        return;
      }
    }
    after = page.after;
  }
}

function projection(records: Array<RecordMessage>) {
  return view(records.map((record, index) => asEntry(record, records[index - 1]?.id ?? null)));
}

async function previous(chat: Reader, end: string | undefined, role: string) {
  let before = end;
  do {
    const page = await chat.historyPage(before, 64);
    const match = page.entries.reverse().find((item) => item.message.role === role);
    if (match) {
      return match.id;
    }
    before = page.before;
  } while (before);
  return undefined;
}

export async function agentWindow(chat: Reader, query: TranscriptQuery): Promise<TranscriptWindow> {
  const { anchor, count, leafId } = query;
  const target = anchor.kind === 'tail' ? leafId : anchor.entryId;
  if (target && leafId && numberOf(target) > numberOf(leafId)) {
    throw new Error('Entry is past the requested leaf');
  }
  if (anchor.kind === 'previous') {
    const match = await previous(chat, target ?? through(leafId), anchor.role);
    if (!match) {
      return { entries: [], hasOlder: false, hasNewer: true };
    }
    const result = await agentWindow(chat, { ...query, leafId: match, anchor: { kind: 'tail' } });
    return { ...result, anchorId: match, hasNewer: match !== leafId };
  }
  const records = await readBack(chat, target, anchor.kind === 'after' ? 1 : count + 1);
  if (target && records.at(-1)?.id !== target) {
    throw new Error('Unknown Agent transcript anchor');
  }
  if (anchor.kind !== 'tail' && target !== leafId) {
    await appendForward(chat, records, anchor.kind === 'before' ? 0 : count, leafId);
  }
  return projection(records).window({ ...query, leafId: undefined });
}

export async function agentContent(chat: Reader, ids: ReadonlyArray<string>, leaf?: string): Promise<TranscriptWindow> {
  const entries = [];
  for (const id of new Set(ids)) {
    if (leaf && numberOf(id) > numberOf(leaf)) {
      throw new Error('Entry is past the requested leaf');
    }
    const records = await readBack(chat, id, 1);
    if (records.at(-1)?.id !== id) {
      throw new Error('Unknown Agent entry');
    }
    entries.push(...projection(records).content([id]).entries);
  }
  return { entries, hasOlder: false, hasNewer: false };
}
