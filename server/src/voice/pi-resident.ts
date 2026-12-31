import type { AgentSession, ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { VOICE_INTERRUPT_CUSTOM_TYPE } from '../../../shared/dist/index.js';
import { VOICE_CALL_ENDED_PROMPT, VOICE_PROMPT_SECTION } from './prompt-section.js';
import type { VoiceInput, VoiceResident } from './resident.js';
import { ensureIdleWithImplicitAbort, waitUnlessCancelled } from './wait-for-idle.js';
import { VoiceContext } from './walk-back.js';

export type VoiceSessionControl = Pick<AgentSession, 'isIdle' | 'isCompacting' | 'abort' | 'waitForIdle' | 'prompt' | 'recallUserMessage' | 'subscribe'> & {
  sessionManager: Pick<AgentSession['sessionManager'], 'getCwd'>;
};

export function createPiResident(pi: ExtensionAPI, getSession: () => VoiceSessionControl): VoiceResident {
  const context = new VoiceContext();
  let prompt: string | undefined;
  let wasOnCall = false;
  let greeting: VoiceInput | undefined;
  let abortSettlement: Promise<void> | undefined;

  pi.on('before_agent_start', (event) => {
    if (prompt || wasOnCall) {
      event.systemPromptOptions.sections[VOICE_PROMPT_SECTION] = prompt ?? VOICE_CALL_ENDED_PROMPT;
    }
  });
  pi.on('context', (event) => context.apply(event.messages));

  const cancel = () => pi.events.emit('pimote:voice:cancel-pending', undefined);
  pi.on('session_before_switch', cancel);
  pi.on('session_before_tree', cancel);
  pi.on('session_before_fork', (event) => {
    if (!('preserveSource' in event && event.preserveSource)) {
      cancel();
    }
  });
  const detach = pi.events.on('pimote:voice:cancel-pending', () => {
    if (prompt) {
      // Pi closes admission during explicit abort. Speech arriving meanwhile
      // belongs to the next run, not to the one being stopped.
      abortSettlement = getSession().waitForIdle();
    }
  });
  pi.on('session_shutdown', detach);

  return {
    get cwd() {
      return getSession().sessionManager.getCwd();
    },
    subscribe(listener) {
      return getSession().subscribe((event) => {
        // The greeting is an extension sentinel, not a caller-authored submission.
        if (greeting && event.type === 'message_start' && event.message.role === 'user' && !event.submission) {
          const content = event.message.content;
          const text = typeof content === 'string' ? content : content.find((block) => block.type === 'text')?.text;
          if (text === greeting.text) {
            const clientMessageId = greeting.id;
            greeting = undefined;
            listener({ ...event, clientMessageId });
            return;
          }
        }
        if (event.type === 'message_end' && event.message.role === 'assistant') {
          listener({ ...event, entryId: context.identify(event.message.timestamp) });
          return;
        }
        listener(event);
      });
    },
    setVoicePrompt(value) {
      wasOnCall ||= !!value;
      prompt = value;
      if (!value) {
        greeting = undefined;
        abortSettlement = undefined;
      }
    },
    async prepare(signal) {
      await ensureIdleWithImplicitAbort(getSession(), signal);
    },
    async submit(input, signal) {
      const session = getSession();
      const settling = abortSettlement ?? (session.isCompacting ? session.waitForIdle() : undefined);
      abortSettlement = undefined;
      if (settling && !(await waitUnlessCancelled(settling, signal))) {
        return;
      }
      if (input.greeting) {
        greeting = input;
      }
      // A fresh prompt resolves at settlement. Admit the next steer at preflight
      // instead, including when asynchronous input hooks delayed startup.
      await new Promise<void>((resolve, reject) => {
        void session
          .prompt(input.text, {
            source: 'extension',
            expandPromptTemplates: false,
            streamingBehavior: 'steer',
            submission: input.greeting ? undefined : { id: input.id, username: input.username },
            preflightResult(result) {
              if (signal.aborted) {
                if (result === 'queued') {
                  session.recallUserMessage(input.id);
                } else if (result === 'started') {
                  // Only a cancelled preflight, before Pi kicks off the agent.
                  void session.abort().catch((error: unknown) => console.warn('[voice] cancelled preflight failed', error));
                }
              }
              resolve();
            },
          })
          .catch(reject);
      });
    },
    withdraw(id) {
      if (greeting?.id === id) {
        greeting = undefined;
      } else {
        getSession().recallUserMessage(id);
      }
    },
    interrupted(kind, heard) {
      pi.appendEntry(VOICE_INTERRUPT_CUSTOM_TYPE, { kind, heard_text: heard });
    },
    async reconcile(changes) {
      context.correct(changes);
    },
  };
}
