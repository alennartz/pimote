import type { ExternalSlot } from './external-conversations.js';
import type { ExternalRecapAccess } from './conversation-recap.js';
import { ConversationAbortError } from './conversation-surface.js';
import type { ConversationSurfaceCallerContext, ConversationSurfaceCommand, ConversationSurfaceCommandResult } from './conversation-surface.js';

/** Translate a validated Pimote surface command without exposing transport or routing to the harness. */
export async function dispatchExternalCommand(
  slot: ExternalSlot,
  command: ConversationSurfaceCommand,
  observer: { readonly clientId: string },
  username: string,
  recap?: ExternalRecapAccess,
  address?: Pick<ConversationSurfaceCallerContext, 'chatAuthor' | 'chatRequestId'>,
): Promise<ConversationSurfaceCommandResult> {
  switch (command.type) {
    case 'prompt':
    case 'steer':
    case 'submit_chat_message': {
      const input = {
        text: command.message,
        author: address?.chatAuthor,
        requestId: address?.chatRequestId,
        images: command.images,
        clientMessageId: command.type === 'steer' ? undefined : command.clientMessageId,
        archiveAfterReplyRevision: command.type === 'submit_chat_message' ? command.archiveAfterReplyRevision : undefined,
      };
      if (command.type === 'prompt') {
        if (slot.canSteer && slot.isStreaming) {
          await slot.steer({ ...input, username }, observer);
          return { outcome: 'started' };
        }
        await slot.prompt({ ...input, username });
        return { outcome: 'started' };
      }
      if (command.type === 'steer') {
        return { outcome: await slot.steer({ ...input, username }, observer) };
      }
      switch (command.delivery) {
        case 'nextTurn':
          if (input.author) {
            await slot.postPassive(input, observer, username);
          } else {
            await slot.stageContext(input, observer, username);
          }
          return undefined;
        case 'followUp':
          return { outcome: await slot.followUp(input, observer, username) };
        case 'steer':
          return { outcome: await slot.submitChat(input, observer, username) };
      }
      throw new Error('Unsupported chat delivery');
    }
    case 'follow_up':
      return { outcome: await slot.followUp({ text: command.message, requestId: address?.chatRequestId }, observer, username) };
    case 'recall_chat_message':
      slot.recallFollowUp(command.submissionId, username);
      return undefined;
    case 'set_chat_hold':
      slot.holdKickoff(command.held);
      return undefined;
    case 'set_chat_typing':
      slot.setTyping(username, command.typing);
      return undefined;
    case 'run_chat_now':
      await slot.runKickoff(observer);
      return undefined;
    case 'get_recap_anchor':
    case 'request_recap':
    case 'mark_caught_up':
      if (!recap) {
        throw new Error('Conversation recap is not available');
      }
      return recap.dispatch(slot.id, slot.messages(), command);
    case 'abort': {
      const { drafts, error } = await slot.cancel(observer);
      if (error !== undefined) {
        throw new ConversationAbortError(error, drafts);
      }
      return drafts;
    }
    case 'get_available_models':
      return { models: slot.availableModels() };
    case 'set_model': {
      const model = await slot.selectModel(command.provider, command.modelId);
      const { thinkingLevel, availableThinkingLevels } = slot.sync().state;
      return { model, thinkingLevel, availableThinkingLevels: availableThinkingLevels ?? [] };
    }
    case 'set_thinking_level':
      return { level: await slot.selectThinkingLevel(command.level) };
    case 'cycle_thinking_level':
      return { level: await slot.cycleThinkingLevel() };
    case 'compact':
      return { result: await slot.compact(command.customInstructions) };
    case 'get_state':
      return { state: slot.sync().state };
    case 'get_conversation_meta':
      return { meta: slot.meta() };
    case 'get_messages':
      return { messages: slot.sync().snapshot?.messages ?? [] };
    case 'get_commands':
      return { commands: [] };
    case 'complete_file_refs':
      if (!command.prefix.startsWith('@') || command.prefix.length > 4096) {
        throw new Error('Invalid file reference prefix');
      }
      return { items: await slot.completeFileRefs(command.prefix) };
    default:
      throw new Error(`The external conversation does not support ${command.type}`);
  }
}
