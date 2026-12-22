import type { ExternalSlot } from './external-sessions.js';
import { SessionAbortError } from './session-surface.js';
import type { SessionSurfaceCommand, SessionSurfaceCommandResult } from './session-surface.js';

/** Translate a validated Pimote surface command without exposing transport or routing to the harness. */
export async function dispatchExternalCommand(
  slot: ExternalSlot,
  command: SessionSurfaceCommand,
  observer: { readonly clientId: string },
  username: string,
): Promise<SessionSurfaceCommandResult> {
  switch (command.type) {
    case 'prompt':
    case 'submit_chat_message': {
      const input = { text: command.message, images: command.images, clientMessageId: command.clientMessageId };
      if (command.type === 'prompt') {
        await slot.prompt({ ...input, username });
        return { outcome: 'started' };
      }
      switch (command.delivery) {
        case 'nextTurn':
          await slot.stageContext(input, observer, username);
          return undefined;
        case 'followUp':
          return { outcome: await slot.followUp(input, observer, username) };
        case 'steer':
          return { outcome: await slot.submitChat(input, observer, username) };
      }
      throw new Error('Unsupported chat delivery');
    }
    case 'follow_up':
      return { outcome: await slot.followUp({ text: command.message }, observer, username) };
    case 'recall_chat_message':
      slot.recallFollowUp(command.submissionId, username);
      return undefined;
    case 'set_chat_hold':
      slot.holdKickoff(command.held);
      return undefined;
    case 'run_chat_now':
      await slot.runKickoff(observer);
      return undefined;
    case 'abort': {
      const { drafts, error } = await slot.cancel(observer);
      if (error !== undefined) {
        throw new SessionAbortError(error, drafts);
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
    case 'get_state':
      return { state: slot.sync().state };
    case 'get_session_meta':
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
      throw new Error(`The external session does not support ${command.type}`);
  }
}
