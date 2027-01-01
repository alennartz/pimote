import type { PimoteCommand, TranscriptAttachment, ConversationMember } from '../../../shared/dist/index.js';
import { availableModels } from '../model-catalog.js';
import { PromptAdmission, promptInputBytes } from '../conversation-prompt-admission.js';
import { transcriptEvent } from '../transcript-event.js';
import type { AgentChat } from './runtime.js';
import type { AgentProjection } from './projection.js';

const admissions = new WeakMap<AgentChat, PromptAdmission>();

export class AgentObserver {
  private readonly unsubscribe: () => void;
  private readonly offClose: () => void;
  private attached = true;

  constructor(
    readonly chat: AgentChat,
    readonly projection: AgentProjection,
    attachment: TranscriptAttachment | undefined,
    send: Parameters<AgentProjection['subscribe']>[0],
    closed: () => void,
    private readonly release?: () => void,
  ) {
    this.unsubscribe = projection.subscribe((event) => send(attachment && event.type !== 'conversation_settings_changed' ? transcriptEvent(event, projection.history) : event));
    this.offClose = chat.onClose(closed);
  }

  detach() {
    this.attached = false;
    this.unsubscribe();
    this.offClose();
    this.release?.();
  }

  async dispatch(command: PimoteCommand, wireBytes?: number, route?: { author: ConversationMember; passive: boolean; requestId: string }) {
    switch (command.type) {
      case 'prompt':
      case 'steer':
      case 'follow_up':
      case 'submit_chat_message': {
        if ('images' in command && command.images?.length) {
          throw new Error('Agent conversations support text only');
        }
        if (command.type === 'submit_chat_message' && (command.archiveAfterReplyRevision !== undefined || command.delivery === 'nextTurn')) {
          throw new Error('Agents do not support delayed delivery or archive after reply');
        }
        const steer =
          command.type === 'steer' ||
          (command.type === 'prompt' && command.streamingBehavior !== 'blocking') ||
          (command.type === 'submit_chat_message' && command.delivery === 'steer');
        const mode = steer ? 'steer' : 'followUp';
        const admission = admissions.get(this.chat) ?? new PromptAdmission();
        admissions.set(this.chat, admission);
        return admission.run(
          async () => {
            if (!this.attached) {
              throw new Error('Agent conversation detached');
            }
            const requestId = 'clientMessageId' in command ? command.clientMessageId : undefined;
            if (route?.passive) {
              await this.chat.appendContext(command.message, route.author, route.requestId);
              return { outcome: 'handled' } as const;
            }
            return this.chat.submit(command.message, requestId, mode, route?.author);
          },
          promptInputBytes(command, wireBytes),
        );
      }
      case 'abort':
        await this.chat.cancel();
        return;
      case 'get_available_models':
        return { models: await availableModels(this.chat.runSettings.models, command.catalog) };
      case 'set_model':
        await this.chat.runSettings.setModel(command.provider, command.modelId);
        return this.projection.settingsChanged();
      case 'set_thinking_level':
        await this.chat.runSettings.setThinkingLevel(command.level);
        return { level: this.projection.settingsChanged().thinkingLevel };
      case 'get_state':
        return { state: this.projection.state() };
      case 'get_messages': {
        const { messages, hasOlder } = this.projection.snapshot();
        return { messages, hasOlder };
      }
      case 'get_conversation_meta':
        return { meta: await this.projection.refreshMeta() };
      case 'get_commands':
        return { commands: [] };
      default:
        throw new Error(`${command.type} is not supported for pinned Agent conversations`);
    }
  }
}
