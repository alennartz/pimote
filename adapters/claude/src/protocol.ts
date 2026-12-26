import type {
  ExternalCompactionResult,
  ExternalHarnessEvent,
  ExternalHarnessOpenOptions,
  ExternalHarnessSession,
  ExternalModelSelection,
  ExternalQuestion,
  ExternalTurnOutcome,
} from '@pimote/sdk/pimote';
import type { SessionConfig } from './options.js';

export interface Startup {
  open: Pick<ExternalHarnessOpenOptions, 'cwd' | 'externalId' | 'modelId' | 'thinkingLevel' | 'seedContext' | 'mcpServers' | 'env' | 'instructions'>;
  config: SessionConfig;
}

export type Action =
  | { type: 'prompt'; args: Parameters<ExternalHarnessSession['prompt']> }
  | { type: 'steer'; args: Parameters<NonNullable<ExternalHarnessSession['steer']>> }
  | { type: 'cancel' }
  | { type: 'fork'; cursor?: string }
  | { type: 'compact'; instructions?: string }
  | { type: 'select'; setting: 'models' | 'thinking'; choice: string };

export type ToWorker = { type: 'request'; id: number; action: Action } | { type: 'answer'; id: number; value?: string } | { type: 'close' };

export type Snapshot = Pick<ExternalHarnessSession, 'title' | 'promptCommands'> & {
  models?: ExternalModelSelection;
  thinking?: ExternalModelSelection;
};

export type Identity = Pick<
  ExternalHarnessSession,
  'externalId' | 'acceptsImages' | 'acceptsPromptContext' | 'readsFolderInstructions' | 'acceptsFileReferences' | 'acceptsForkCursor'
> & {
  canFork: boolean;
  canSteer: boolean;
  canCompact: boolean;
};

export interface Reply {
  type: 'reply';
  id: number;
  snapshot: Snapshot;
  failed?: boolean;
  outcome?: ExternalTurnOutcome;
  forkId?: string;
  compaction?: ExternalCompactionResult;
}

export type Dialog = { type: 'question'; id: number; request: Omit<ExternalQuestion, 'signal'> };

export type FromWorker =
  | { type: 'ready'; identity: Identity; snapshot: Snapshot }
  | { type: 'event'; event: ExternalHarnessEvent; snapshot?: Snapshot }
  | Dialog
  | { type: 'dismiss'; id: number }
  | { type: 'exit' }
  | Reply;
