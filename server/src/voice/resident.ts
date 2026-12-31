import type { AgentSessionEvent } from '@earendil-works/pi-coding-agent';

/** One resident's live stream. Assistant message_start through message_end identify a single provider response. */
export type ResidentEvent = AgentSessionEvent & { entryId?: string; clientMessageId?: string };

export interface VoiceInput {
  id: string;
  username: string;
  text: string;
  greeting: boolean;
}

export interface SpeechCorrection {
  /** The final assistant entry, if available, and original timestamp for the Pi context hook. */
  entryId?: string;
  timestamp: number;
  contentIndex: number;
  heard: string;
}

/** Scope a voice call to the foreground conversation, never the whole Agent. */
export interface VoiceResident {
  cwd: string;
  subscribe(listener: (event: ResidentEvent) => void): () => void;
  setVoicePrompt(prompt: string | undefined): void;
  /** Interrupt a prior foreground run and wait for settlement. */
  prepare(signal: AbortSignal, voiceModel?: string): Promise<void>;
  /** Resolve at admission, not when the answer is complete. */
  submit(input: VoiceInput, signal: AbortSignal): Promise<void>;
  withdraw(id: string): void;
  /** Record the interruption without adding a user message or starting a run. */
  interrupted?(kind: 'abort' | 'rollback', heard: string): void;
  /** Correct only the listed text blocks. Empty hearing removes the block. */
  reconcile(corrections: ReadonlyArray<SpeechCorrection>): Promise<void>;
}
