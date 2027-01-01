import { readdir } from 'node:fs/promises';
import { isPimoteTokenTotals } from '../../shared/dist/index.js';
import type { PimoteAgentMessage, PimoteTokenTotals } from '../../shared/dist/index.js';
import { FileConversationJsonStore } from './conversation-json-store.js';

export interface ExternalStagedPost {
  entryId: string;
  directed?: boolean;
  bytes: number;
}

export interface ExternalKickoffRecord {
  starterEntryId: string;
  startedAtMs: number;
}

export interface ExternalConversationPreferences {
  modelId?: string;
  thinkingLevel?: string;
}

export interface ExternalConversationRecord {
  version: 1;
  id: string;
  workspacePath: string;
  harnessId: string;
  harnessLabel: string;
  externalId: string;
  name?: string;
  harnessTitle?: string;
  pendingSeedContext?: string;
  tokenUsage?: PimoteTokenTotals;
  lifetimeCostUsd?: number;
  preferences?: ExternalConversationPreferences;
  archived: boolean;
  archivedAt?: string;
  archivedBy?: string;
  created: string;
  modified: string;
  messages: Array<PimoteAgentMessage>;
  forkCursors?: Record<string, string>;
  stagedContext?: Array<ExternalStagedPost>;
  kickoff?: ExternalKickoffRecord;
  turnPending: boolean;
}

function isStagedPost(value: unknown): value is ExternalStagedPost {
  return (
    typeof value === 'object' &&
    value !== null &&
    'entryId' in value &&
    typeof value.entryId === 'string' &&
    (!('directed' in value) || typeof value.directed === 'boolean') &&
    'bytes' in value &&
    typeof value.bytes === 'number' &&
    Number.isSafeInteger(value.bytes) &&
    value.bytes > 0
  );
}

function isKickoffRecord(value: unknown): value is ExternalKickoffRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'starterEntryId' in value &&
    typeof value.starterEntryId === 'string' &&
    'startedAtMs' in value &&
    typeof value.startedAtMs === 'number' &&
    Number.isFinite(value.startedAtMs)
  );
}

function isPreferences(value: unknown): value is ExternalConversationPreferences {
  return (
    typeof value === 'object' &&
    value !== null &&
    (!('modelId' in value) || typeof value.modelId === 'string') &&
    (!('thinkingLevel' in value) || typeof value.thinkingLevel === 'string')
  );
}

function isForkCursors(value: unknown): value is Record<string, string> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && Object.values(value).every((entry) => typeof entry === 'string' && entry.length > 0);
}

function isRecord(value: unknown): value is ExternalConversationRecord {
  if (typeof value === 'object' && value !== null && 'folderPath' in value && !('workspacePath' in value)) {
    Object.assign(value, { workspacePath: value.folderPath });
  }
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'id' in value &&
    typeof value.id === 'string' &&
    'workspacePath' in value &&
    typeof value.workspacePath === 'string' &&
    'harnessId' in value &&
    typeof value.harnessId === 'string' &&
    'harnessLabel' in value &&
    typeof value.harnessLabel === 'string' &&
    'externalId' in value &&
    typeof value.externalId === 'string' &&
    value.externalId !== '' &&
    'archived' in value &&
    typeof value.archived === 'boolean' &&
    (!('archivedAt' in value) || typeof value.archivedAt === 'string') &&
    (!('archivedBy' in value) || typeof value.archivedBy === 'string') &&
    (!('name' in value) || typeof value.name === 'string') &&
    (!('harnessTitle' in value) || typeof value.harnessTitle === 'string') &&
    (!('pendingSeedContext' in value) || typeof value.pendingSeedContext === 'string') &&
    (!('tokenUsage' in value) || isPimoteTokenTotals(value.tokenUsage)) &&
    (!('lifetimeCostUsd' in value) || (typeof value.lifetimeCostUsd === 'number' && Number.isFinite(value.lifetimeCostUsd) && value.lifetimeCostUsd >= 0)) &&
    (!('preferences' in value) || isPreferences(value.preferences)) &&
    (!('forkCursors' in value) || isForkCursors(value.forkCursors)) &&
    (!('stagedContext' in value) || (Array.isArray(value.stagedContext) && value.stagedContext.every(isStagedPost))) &&
    (!('kickoff' in value) || isKickoffRecord(value.kickoff)) &&
    'created' in value &&
    typeof value.created === 'string' &&
    'modified' in value &&
    typeof value.modified === 'string' &&
    'turnPending' in value &&
    typeof value.turnPending === 'boolean' &&
    'messages' in value &&
    Array.isArray(value.messages) &&
    value.messages.every(
      (message: unknown) =>
        typeof message === 'object' &&
        message !== null &&
        'role' in message &&
        typeof message.role === 'string' &&
        'content' in message &&
        Array.isArray(message.content) &&
        message.content.every((block: unknown) => typeof block === 'object' && block !== null && 'type' in block && typeof block.type === 'string'),
    )
  );
}

export async function listExternalConversationIds(directory: string): Promise<Array<string>> {
  try {
    const entries = await readdir(directory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && /^(?:external-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.json$/i.test(entry.name))
      .map(({ name }) => name.slice(0, -'.json'.length));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return [];
    }
    throw error;
  }
}

export class ExternalConversationStorage extends FileConversationJsonStore<ExternalConversationRecord> {
  constructor(private readonly directory: string) {
    super(directory, isRecord);
  }

  async list(): Promise<Array<ExternalConversationRecord>> {
    const records: Array<ExternalConversationRecord> = [];
    for (const id of await listExternalConversationIds(this.directory)) {
      const record = await this.read(id);
      if (record?.id === id) {
        records.push(record);
      }
    }
    return records;
  }
}
