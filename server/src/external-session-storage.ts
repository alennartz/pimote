import { readdir } from 'node:fs/promises';
import type { PimoteAgentMessage } from '../../shared/dist/index.js';
import { FileSessionJsonStore } from './session-json-store.js';

export interface ExternalSessionRecord {
  version: 1;
  id: string;
  folderPath: string;
  harnessId: string;
  harnessLabel: string;
  externalId: string;
  name?: string;
  archived: boolean;
  created: string;
  modified: string;
  messages: Array<PimoteAgentMessage>;
  turnPending: boolean;
}

function isRecord(value: unknown): value is ExternalSessionRecord {
  return (
    typeof value === 'object' &&
    value !== null &&
    'version' in value &&
    value.version === 1 &&
    'id' in value &&
    typeof value.id === 'string' &&
    'folderPath' in value &&
    typeof value.folderPath === 'string' &&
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

export class ExternalSessionStorage extends FileSessionJsonStore<ExternalSessionRecord> {
  constructor(private readonly directory: string) {
    super(directory, isRecord);
  }

  async list(): Promise<Array<ExternalSessionRecord>> {
    let entries;
    try {
      entries = await readdir(this.directory, { withFileTypes: true });
    } catch (error) {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }
    const records: Array<ExternalSessionRecord> = [];
    for (const entry of entries) {
      if (!entry.isFile() || !/^external-[0-9a-f-]{36}\.json$/.test(entry.name)) {
        continue;
      }
      const id = entry.name.slice(0, -'.json'.length);
      const record = await this.read(id);
      if (record?.id === id) {
        records.push(record);
      }
    }
    return records;
  }
}
