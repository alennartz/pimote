import { obj, str } from '@earendil-works/pi-schema';
import type { Static } from '@earendil-works/pi-schema';
import { Type } from 'typebox';
import {
  FILE_DOWNLOAD_TOOL_DESCRIPTION,
  FILE_DOWNLOAD_TOOL_GUIDELINES,
  FILE_DOWNLOAD_TOOL_SNIPPET,
  CANCEL_FILE_SEND_TOOL_DESCRIPTION,
  CANCEL_FILE_SEND_TOOL_SNIPPET,
} from './prompt.js';
import type { DownloadItem, DownloadManager } from './manager.js';

export const downloadTools = {
  offer: {
    name: 'pimote_send_file',
    label: 'Offer file download',
    description: FILE_DOWNLOAD_TOOL_DESCRIPTION,
    promptSnippet: FILE_DOWNLOAD_TOOL_SNIPPET,
    promptGuidelines: FILE_DOWNLOAD_TOOL_GUIDELINES,
    parameters: obj({
      path: str({ description: 'Regular-file path, absolute or relative to the current working directory.' }),
    }),
  },
  cancel: {
    name: 'pimote_cancel_file_send',
    label: 'Cancel offered file download',
    description: CANCEL_FILE_SEND_TOOL_DESCRIPTION,
    promptSnippet: CANCEL_FILE_SEND_TOOL_SNIPPET,
    promptGuidelines: [],
    parameters: obj({
      id: str({ description: 'Opaque offer id returned by pimote_send_file.' }),
    }),
    annotations: { idempotentHint: true },
  },
};

export type SendFileToolInput = Static<typeof downloadTools.offer.parameters>;

/** Agent-facing metadata; the one-shot href is reserved for the client event. */
export type SendFileToolOutput = Pick<DownloadItem, 'id' | 'filename' | 'sizeBytes'>;

/** TypeBox schema of {@link SendFileToolOutput} (the tool's outputSchema). */
export const SendFileToolOutputSchema = Type.Object({
  id: Type.String(),
  filename: Type.String(),
  sizeBytes: Type.Integer(),
});

export type CancelFileSendToolInput = Static<typeof downloadTools.cancel.parameters>;

export interface CancelFileSendToolOutput {
  cancelled: boolean;
}

/** TypeBox schema of {@link CancelFileSendToolOutput} (the tool's outputSchema). */
export const CancelFileSendToolOutputSchema = Type.Object({
  cancelled: Type.Boolean(),
});

export interface FileDownloadToolContext {
  manager: DownloadManager;
  conversationId: string;
  workspaceRoot: string;
}

/** Adapter boundary for the `pimote_send_file` tool. */
export async function executeSendFileTool(input: SendFileToolInput, context: FileDownloadToolContext): Promise<SendFileToolOutput> {
  const offered = await context.manager.offer({
    conversationId: context.conversationId,
    workspaceRoot: context.workspaceRoot,
    path: input.path,
  });

  const { id, filename, sizeBytes } = offered;
  return { id, filename, sizeBytes };
}

/** Adapter boundary for the `pimote_cancel_file_send` tool. */
export async function executeCancelFileSendTool(input: CancelFileSendToolInput, context: FileDownloadToolContext): Promise<CancelFileSendToolOutput> {
  return context.manager.cancel(context.conversationId, input.id);
}
