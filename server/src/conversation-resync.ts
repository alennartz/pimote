import { randomUUID } from 'node:crypto';
import type { FullResyncEvent, FullResyncStartEvent, PimoteSurfaceEvent, RestoreMode, TranscriptAttachment } from '../../shared/dist/index.js';
import type { ConversationSurface, ConversationSurfaceSync } from './conversation-surface.js';

const MAX_FRAME_BYTES = 256 * 1024;
const MAX_CHUNK_PAYLOAD_BYTES = MAX_FRAME_BYTES - 1024;
const JSON_CHUNK_BYTES = 32 * 1024;

export type SnapshotProjection = (snapshot: FullResyncEvent) => FullResyncEvent;

type SendFrame = (event: PimoteSurfaceEvent) => boolean;

function* jsonFragments(parts: Iterable<string>): Generator<{ offset: number; data: string; final: boolean }> {
  let data = '';
  let bytes = 0;
  let position = 0;
  for (const part of parts) {
    for (let offset = 0; offset < part.length;) {
      let end = Math.min(offset + 8192, part.length);
      const last = part.charCodeAt(end - 1);
      if (end < part.length && last >= 0xd8_00 && last <= 0xdb_ff) {
        end--;
      }
      const piece = part.slice(offset, end);
      const pieceBytes = Buffer.byteLength(piece);
      if (bytes > 0 && bytes + pieceBytes > JSON_CHUNK_BYTES) {
        yield { offset: position, data, final: false };
        position += data.length;
        data = '';
        bytes = 0;
      }
      data += piece;
      bytes += pieceBytes;
      offset = end;
    }
  }
  yield { offset: position, data, final: true };
}

function* serializedMessageJson(serializedMessages: ReadonlyArray<string>): Generator<string> {
  yield '[';
  for (let index = 0; index < serializedMessages.length; index++) {
    if (index > 0) {
      yield ',';
    }
    yield serializedMessages[index];
  }
  yield ']';
}

export function sendFullResync(source: FullResyncEvent, send: SendFrame, project?: SnapshotProjection): boolean {
  // Project before computing JSON offsets. A forwarded envelope also needs
  // room for the gateway's qualified IDs and child-view wrapper.
  const snapshot = project ? project(source) : source;
  let bytes = Buffer.byteLength(JSON.stringify({ ...snapshot, messages: [], branchEntryIds: [] }));
  const serializedMessages: Array<string> = [];
  const messageBytes: Array<number> = [];
  let hasOversizedMessage = false;

  for (const message of snapshot.messages) {
    const encoded = JSON.stringify(message);
    const encodedBytes = Buffer.byteLength(encoded);
    serializedMessages.push(encoded);
    messageBytes.push(encodedBytes);
    if (encodedBytes > MAX_CHUNK_PAYLOAD_BYTES) {
      hasOversizedMessage = true;
    }
    bytes += encodedBytes + 1;
    if (bytes > MAX_FRAME_BYTES) {
      break;
    }
  }
  if (bytes <= MAX_FRAME_BYTES) {
    for (const id of snapshot.branchEntryIds ?? []) {
      bytes += Buffer.byteLength(JSON.stringify(id)) + 1;
      if (bytes > MAX_FRAME_BYTES) {
        break;
      }
    }
  }
  if (bytes <= (project ? MAX_CHUNK_PAYLOAD_BYTES : MAX_FRAME_BYTES)) {
    return send(snapshot);
  }

  const { type: _type, messages, branchEntryIds, streamingMessage, runningToolCallIds, codemodeExecutions, chat, ...state } = snapshot;
  for (let index = serializedMessages.length; index < messages.length; index++) {
    const encoded = JSON.stringify(messages[index]);
    const encodedBytes = Buffer.byteLength(encoded);
    serializedMessages.push(encoded);
    messageBytes.push(encodedBytes);
    if (encodedBytes > MAX_CHUNK_PAYLOAD_BYTES) {
      hasOversizedMessage = true;
    }
  }

  const conversationId = snapshot.conversationId;
  const snapshotId = randomUUID();
  const start: FullResyncStartEvent = {
    ...state,
    type: 'full_resync_start',
    snapshotId,
    totalMessages: messages.length,
  };
  if (branchEntryIds !== undefined) {
    start.totalBranchEntryIds = branchEntryIds.length;
  }
  if (streamingMessage !== undefined) {
    start.hasStreamingMessage = true;
  }
  if (runningToolCallIds !== undefined) {
    start.hasRunningToolCallIds = true;
  }
  if (codemodeExecutions !== undefined) {
    start.hasCodemodeExecutions = true;
  }
  if (chat !== undefined) {
    start.hasChat = true;
  }
  if (!send(start)) {
    return false;
  }
  if (messages.length > 0) {
    if (hasOversizedMessage) {
      for (const chunk of jsonFragments(serializedMessageJson(serializedMessages))) {
        if (!send({ type: 'full_resync_json_chunk', conversationId, snapshotId, ...chunk })) {
          return false;
        }
      }
    } else {
      let batch: Array<FullResyncEvent['messages'][number]> = [];
      let batchBytes = 2;
      let offset = 0;
      for (let index = 0; index < messages.length; index++) {
        const encodedBytes = messageBytes[index] + 1;
        if (batch.length > 0 && batchBytes + encodedBytes > MAX_CHUNK_PAYLOAD_BYTES) {
          if (!send({ type: 'full_resync_chunk', conversationId, snapshotId, offset, messages: batch })) {
            return false;
          }
          offset += batch.length;
          batch = [];
          batchBytes = 2;
        }
        batch.push(messages[index]);
        batchBytes += encodedBytes;
      }
      if (batch.length > 0 && !send({ type: 'full_resync_chunk', conversationId, snapshotId, offset, messages: batch })) {
        return false;
      }
    }
  }
  if (branchEntryIds !== undefined) {
    let ids: Array<string> = [];
    let idBytes = 2;
    let offset = 0;
    for (const id of branchEntryIds) {
      const encodedBytes = Buffer.byteLength(JSON.stringify(id)) + 1;
      if (ids.length > 0 && idBytes + encodedBytes > MAX_FRAME_BYTES - 1024) {
        if (!send({ type: 'full_resync_branch_chunk', conversationId, snapshotId, offset, ids })) {
          return false;
        }
        offset += ids.length;
        ids = [];
        idBytes = 2;
      }
      ids.push(id);
      idBytes += encodedBytes;
    }
    if (ids.length > 0 && !send({ type: 'full_resync_branch_chunk', conversationId, snapshotId, offset, ids })) {
      return false;
    }
  }
  const fields = { streamingMessage, runningToolCallIds, codemodeExecutions, chat };
  for (const field of ['streamingMessage', 'runningToolCallIds', 'codemodeExecutions', 'chat'] as const) {
    if (fields[field] === undefined) {
      continue;
    }
    for (const chunk of jsonFragments([JSON.stringify(fields[field])])) {
      if (!send({ type: 'full_resync_data_chunk', conversationId, snapshotId, field, ...chunk })) {
        return false;
      }
    }
  }
  return true;
}

function sendSyncPayload(
  surface: Pick<ConversationSurface, 'conversationId'>,
  sync: ConversationSurfaceSync,
  send: SendFrame,
  mode: RestoreMode,
  project?: SnapshotProjection,
): boolean {
  const conversationId = surface.conversationId;
  if (!send({ type: 'conversation_restore', conversationId, mode, status: 'started' })) {
    return false;
  }
  if (sync.snapshot && !sendFullResync({ ...sync.snapshot, type: 'full_resync', conversationId }, send, project)) {
    return false;
  }
  if (sync.events && !send({ type: 'buffered_events', conversationId, events: [...sync.events] })) {
    return false;
  }
  if (sync.transcript && !send(sync.transcript)) {
    return false;
  }
  const restored = { type: 'connection_restored' as const, conversationId, cursor: sync.cursor, replayId: sync.replayId, state: sync.state };
  if (!send(restored)) {
    return false;
  }
  return send({ type: 'conversation_restore', conversationId, mode, status: 'completed' });
}

export class ConversationEventGate {
  private pending: Array<PimoteSurfaceEvent> = [];
  private ready = false;
  private covered?: { cursor: number; snapshot: boolean; runningToolCallIds: ReadonlyArray<string> };
  private replayed = new Set<number>();

  constructor(
    private readonly forward: SendFrame,
    private readonly project?: SnapshotProjection,
  ) {}

  send(event: PimoteSurfaceEvent): boolean {
    if (!this.ready) {
      if (event.type === 'queued_drafts_restored') {
        return false;
      }
      this.pending.push(event);
      return true;
    }
    return this.coveredBySync(event) || this.forward(event);
  }

  private coveredBySync(event: PimoteSurfaceEvent): boolean {
    const sync = this.covered;
    if (!sync || !('cursor' in event) || typeof event.cursor !== 'number' || event.cursor > sync.cursor) {
      return false;
    }
    if (sync.snapshot) {
      if (event.type === 'extension_error') {
        return false;
      }
      if (event.type === 'tool_execution_update' && sync.runningToolCallIds.includes(event.toolCallId)) {
        return false;
      }
      return true;
    }
    return this.replayed.has(event.cursor) || event.type === 'message_update' || event.type === 'conversation_chat';
  }

  synchronize(
    surface: Pick<ConversationSurface, 'conversationId' | 'sync'> & Partial<Pick<ConversationSurface, 'restoreQueuedDrafts'>>,
    clientId: string,
    after?: number,
    noCursorMode: RestoreMode = 'full_resync_no_cursor',
    replayId?: string,
    attachment?: TranscriptAttachment,
  ) {
    const sync = surface.sync(after, replayId, attachment);
    const mode = sync.events ? 'incremental_replay' : sync.transcript ? 'transcript_sync' : after === undefined ? noCursorMode : 'full_resync_cursor_stale';
    const delivered = sendSyncPayload(surface, sync, this.forward, mode, this.project);
    if (!delivered) {
      throw new Error('WebSocket delivery failed');
    }
    const baseline = sync.snapshot ?? sync.transcript;
    this.covered = { cursor: sync.cursor, snapshot: !sync.events, runningToolCallIds: baseline?.runningToolCallIds ?? [] };
    this.replayed = new Set(sync.events?.flatMap((event) => ('cursor' in event ? [event.cursor] : [])) ?? []);
    this.ready = true;
    const pending = this.pending;
    this.pending = [];
    for (const event of pending) {
      // A snapshot already holds the presentations that queued updates describe.
      const covered = event.type === 'conversation_settings_changed' || (baseline !== undefined && event.type === 'presentation_update');
      if (!covered) {
        this.send(event);
      }
    }
    surface.restoreQueuedDrafts?.(clientId);
    return { mode, cursor: sync.cursor };
  }

  flush(): void {
    this.ready = true;
    const pending = this.pending;
    this.pending = [];
    for (const event of pending) {
      this.forward(event);
    }
  }
}
