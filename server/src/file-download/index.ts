import type { ExtensionAPI, ExtensionContext, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import type { DownloadManager, DownloadUpdateEvent } from './manager.js';
import { downloadTools, executeCancelFileSendTool, executeSendFileTool, CancelFileSendToolOutputSchema, SendFileToolOutputSchema } from './tools.js';
import type { CancelFileSendToolInput, FileDownloadToolContext, SendFileToolInput } from './tools.js';
import { jsonToolResult } from '../tool-result.js';

export interface CreateFileDownloadExtensionOptions {
  manager: DownloadManager;
  retainOnShutdown?: boolean;
  /** Snapshot a file before offering it from an ephemeral workspace. */
  preparePath?: (path: string, workspaceRoot: string) => Promise<string>;
}

function publishUpdate(pi: ExtensionAPI, update: DownloadUpdateEvent): void {
  pi.events.emit('pimote:downloads', update);
}

/** Build the pi extension adapter for conversation-scoped file downloads. */
export function createFileDownloadExtension(options: CreateFileDownloadExtensionOptions): ExtensionFactory {
  const { manager } = options;

  function toolContext(ctx: ExtensionContext): FileDownloadToolContext {
    return {
      manager,
      conversationId: ctx.sessionManager.getSessionId(),
      workspaceRoot: ctx.cwd,
    };
  }

  return (pi: ExtensionAPI) => {
    pi.registerTool({
      ...downloadTools.offer,
      exposure: 'direct',
      outputSchema: SendFileToolOutputSchema,
      execute: async (_callId, input: SendFileToolInput, _signal, _onUpdate, ctx) => {
        const path = options.preparePath ? await options.preparePath(input.path, ctx.cwd) : input.path;
        return jsonToolResult(await executeSendFileTool({ path }, toolContext(ctx)));
      },
    });

    pi.registerTool({
      ...downloadTools.cancel,
      exposure: 'direct',
      outputSchema: CancelFileSendToolOutputSchema,
      execute: async (_callId, input: CancelFileSendToolInput, _signal, _onUpdate, ctx) => {
        return jsonToolResult(await executeCancelFileSendTool(input, toolContext(ctx)));
      },
    });

    pi.on('session_start', async (_event: unknown, ctx: ExtensionContext) => {
      const conversationId = ctx.sessionManager.getSessionId();
      await manager.activate(conversationId, (update) => publishUpdate(pi, update));
    });

    pi.on('session_shutdown', (_event: unknown, ctx: ExtensionContext) => {
      const conversationId = ctx.sessionManager.getSessionId();
      if (options.retainOnShutdown) {
        manager.detach(conversationId);
      } else {
        manager.deactivate(conversationId);
      }
    });
  };
}

export type {
  DownloadClaim,
  DownloadItem,
  DownloadManager,
  DownloadOfferedUpdateEvent,
  DownloadSnapshotUpdateEvent,
  DownloadStoreDocument,
  DownloadStoreEntry,
  DownloadUpdateCause,
  DownloadUpdateEvent,
  OfferDownloadInput,
} from './manager.js';
export { createDownloadManager } from './manager.js';
export type { CancelFileSendToolInput, CancelFileSendToolOutput, SendFileToolInput, SendFileToolOutput } from './tools.js';
export { serveFileDownloadRoute } from './http-handler.js';
