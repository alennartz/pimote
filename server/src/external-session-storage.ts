import { readdir } from 'node:fs/promises';
import { isPimoteTokenTotals } from '../../shared/dist/index.js';
import type { HandoffOrigin, PimoteAgentMessage, PimoteTokenTotals } from '../../shared/dist/index.js';
import { FileSessionJsonStore } from './session-json-store.js';

export interface ExternalStagedPost {
  entryId: string;
  bytes: number;
}

export interface ExternalKickoffRecord {
  starterEntryId: string;
  startedAtMs: number;
}

export interface ExternalSessionPreferences {
  modelId?: string;
  thinkingLevel?: string;
}

export interface ExternalSessionRecord {
  version: 1;
  id: string;
  workspacePath: string;
  harnessId: string;
  harnessLabel: string;
  externalId: string;
  name?: string;
  harnessTitle?: string;
  handedOffFrom?: HandoffOrigin;
  pendingSeedContext?: string;
  tokenUsage?: PimoteTokenTotals;
  lifetimeCostUsd?: number;
  preferences?: ExternalSessionPreferences;
  archived: boolean;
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

function isPreferences(value: unknown): value is ExternalSessionPreferences {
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

function isHandoffOrigin(value: unknown): value is HandoffOrigin {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    'sessionId' in value &&
    typeof value.sessionId === 'string' &&
    value.sessionId.length > 0 &&
    (!('entryId' in value) || value.entryId === undefined || typeof value.entryId === 'string') &&
    (!('title' in value) || value.title === undefined || typeof value.title === 'string')
  );
}

function isRecord(value: unknown): value is ExternalSessionRecord {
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
    (!('name' in value) || typeof value.name === 'string') &&
    (!('harnessTitle' in value) || typeof value.harnessTitle === 'string') &&
    (!('handedOffFrom' in value) || isHandoffOrigin(value.handedOffFrom)) &&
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

export async function listExternalSessionIds(directory: string): Promise<Array<string>> {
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

export class ExternalSessionStorage extends FileSessionJsonStore<ExternalSessionRecord> {
  constructor(private readonly directory: string) {
    super(directory, isRecord);
  }

  async list(): Promise<Array<ExternalSessionRecord>> {
    const records: Array<ExternalSessionRecord> = [];
    for (const id of await listExternalSessionIds(this.directory)) {
      const record = await this.read(id);
      if (record?.id === id) {
        records.push(record);
      }
    }
    return records;
  }
}
