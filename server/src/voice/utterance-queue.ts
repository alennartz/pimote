import { randomUUID } from 'node:crypto';
import type { AgentSession } from '@earendil-works/pi-coding-agent';
import { ensureIdleWithImplicitAbort, waitUnlessCancelled } from './wait-for-idle.js';

export type VoiceConversationControl = Pick<AgentSession, 'isIdle' | 'isCompacting' | 'abort' | 'waitForIdle' | 'prompt' | 'recallUserMessage' | 'subscribe'>;

interface Utterance {
  text: string;
  id: string;
}

/** Serialize prompt admission, not whole runs. Once admitted, Pi owns steering order. */
export class VoiceUtteranceQueue {
  private controller = new AbortController();
  private admission = Promise.resolve();
  private earlySpeech?: Array<Utterance>;
  private username = 'default';
  private abortSettlement?: Promise<void>;
  private readonly pending = new Set<string>();
  private latest?: string;
  private unsubscribe?: () => void;

  constructor(
    private readonly getConversation: () => VoiceConversationControl,
    private readonly reportError: (error: unknown) => void,
    private readonly onDelivered: () => void,
    private readonly onGreetingStarted?: () => void,
  ) {}

  beginCall(username: string): void {
    this.username = username;
    // Speechmux may connect while the interpreter model is still being set.
    this.earlySpeech = [];
    this.unsubscribe = this.getConversation().subscribe((event) => {
      if (event.type !== 'message_start' || !event.submission) {
        return;
      }
      const { id } = event.submission;
      if (this.pending.delete(id) && id === this.latest) {
        this.onDelivered();
      }
    });
  }

  greet(text: string): void {
    this.enqueue(text);
    for (const utterance of this.earlySpeech ?? []) {
      this.enqueue(utterance.text, utterance.id);
    }
    this.earlySpeech = undefined;
  }

  interruptPlayback(): void {
    this.latest = undefined;
  }

  submit(text: string): void {
    const id = randomUUID();
    this.latest = id;
    if (this.earlySpeech) {
      this.earlySpeech.push({ text, id });
    } else {
      this.enqueue(text, id);
    }
  }

  endCall(): void {
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    this.earlySpeech = undefined;
    this.cancelPending();
  }

  beforeAbort(): void {
    this.cancelPending();
    if (this.unsubscribe) {
      // Pi closes steering admission while an explicit abort winds down.
      this.abortSettlement = this.getConversation().waitForIdle();
    }
  }

  cancelPending(): void {
    this.abortSettlement = undefined;
    this.controller.abort();
    this.controller = new AbortController();
    this.latest = undefined;
    this.earlySpeech?.splice(0);
    for (const id of this.pending) {
      this.getConversation().recallUserMessage(id);
    }
    this.pending.clear();
  }

  private enqueue(text: string, id?: string): void {
    const { signal } = this.controller;
    this.admission = this.admission
      .then(() => this.admit(signal, text, id))
      .catch((error: unknown) => {
        if (!signal.aborted) {
          this.reportError(error);
        }
      });
  }

  private async admit(signal: AbortSignal, text: string, id?: string): Promise<void> {
    if (signal.aborted) {
      return;
    }
    const session = this.getConversation();
    if (!id) {
      await ensureIdleWithImplicitAbort(session, signal);
    } else if (this.abortSettlement) {
      const settling = this.abortSettlement;
      this.abortSettlement = undefined;
      await waitUnlessCancelled(settling, signal);
    } else if (session.isCompacting) {
      await waitUnlessCancelled(session.waitForIdle(), signal);
    }
    if (signal.aborted) {
      return;
    }
    const submission = id ? { id, username: this.username } : undefined;
    if (id) {
      this.pending.add(id);
    }
    // A fresh prompt resolves at settlement. Release the next utterance
    // at preflight instead, including when input hooks delayed the first one.
    await new Promise<void>((resolve) => {
      void session
        .prompt(text, {
          source: 'extension',
          expandPromptTemplates: false,
          streamingBehavior: 'steer',
          submission,
          preflightResult: (result) => {
            if (signal.aborted) {
              // Cancellation during async input processing predates admission.
              if (result === 'started') {
                void session.abort().catch((error: unknown) => console.warn('[voice] cancelled prompt abort failed', error));
              } else if (id && result === 'queued') {
                session.recallUserMessage(id);
              }
            } else if (!id && result === 'started') {
              // Pi has reserved this run. Queue notices can steer but cannot
              // race the greeting by starting an independent run.
              this.onGreetingStarted?.();
            }
            if (id && result === 'handled') {
              this.pending.delete(id);
            }
            resolve();
          },
        })
        .catch((error: unknown) => {
          if (id) {
            this.pending.delete(id);
          }
          if (!signal.aborted) {
            this.reportError(error);
          }
          resolve();
        });
    });
  }
}
