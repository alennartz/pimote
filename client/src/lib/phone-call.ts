import type { VoiceCallState } from './stores/voice-call.svelte.js';

export interface PhoneCall extends VoiceCallState {
  /** Android call instance, distinct even on a redial of the same session. */
  id: string | null;
  held: boolean;
  systemMuted: boolean;
  route: string | null;
  routes: Array<string>;
}
