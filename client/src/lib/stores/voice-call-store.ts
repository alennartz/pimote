import type { PimoteCommand } from '@pimote/shared';
import { androidHost } from '#lib/host/index.js';
import { NativeVoiceCallStore } from './native-voice-call.svelte.js';
import type { VoiceCallSeams } from './voice-call.svelte.js';
import { VoiceCallStore } from './voice-call.svelte.js';
import { connection } from './connection.svelte.js';
import { abortSession } from './session-registry.svelte.js';

// The browser seams pull in WebRTC, audio, and signalling code most sessions
// never use. Load them behind a dynamic import; the forwarding seams keep the
// store instance, its reactive state, and every consumer unchanged.
let realSeams: VoiceCallSeams | null = null;
let seamsLoading: Promise<VoiceCallSeams> | null = null;

function ensureSeams(): Promise<VoiceCallSeams> {
  if (realSeams) {
    return Promise.resolve(realSeams);
  }
  seamsLoading ??= import('./voice-call-seams.js')
    .then((module) => {
      const seams = module.createBrowserVoiceCallSeams({
        connection,
        getSessionId: () => browser?.state.sessionId ?? null,
        onPeerReady: (sessionId: string) => {
          browser?.handleServerEvent({ type: 'call_ready', sessionId });
        },
      });
      realSeams = seams;
      return seams;
    })
    .catch((error: unknown) => {
      seamsLoading = null;
      throw error;
    });
  return seamsLoading;
}

const voiceSeams: VoiceCallSeams = {
  async sendCommand(cmd: PimoteCommand) {
    return (await ensureSeams()).sendCommand(cmd);
  },
  // createPeerConnection and openSignaling only run inside a call flow whose
  // sendCommand already resolved, so the module is loaded by then.
  createPeerConnection: () => {
    if (!realSeams) {
      throw new Error('voice_seams_not_loaded');
    }
    return realSeams.createPeerConnection();
  },
  getUserMedia: () => ensureSeams().then((seams) => seams.getUserMedia()),
  openSignaling: (url) => {
    if (!realSeams) {
      throw new Error('voice_seams_not_loaded');
    }
    return realSeams.openSignaling(url);
  },
  getRemoteAudioLevel: () => realSeams?.getRemoteAudioLevel?.() ?? null,
  now: () => realSeams?.now?.() ?? Date.now(),
};

// Embedded clients never bind a second call, even if this host lacks voice support.
const browser = androidHost ? null : new VoiceCallStore({ ...voiceSeams, abortSession });
const native = androidHost ? new NativeVoiceCallStore(androidHost.voice) : null;

export const voiceCallStore = {
  browser,
  native,
  async startCall(sessionId: string) {
    if (native) {
      native.startCall(sessionId);
    } else {
      await browser?.startCall(sessionId);
    }
  },
};

/** Inbound peer audio level (0..1) for the calling-mode pulse animation.
 *  Returns 0 when no analyser is attached. */
export function getRemoteAudioLevel(): number {
  return voiceSeams.getRemoteAudioLevel?.() ?? 0;
}

if (browser) {
  connection.onEvent((event) => {
    if (event.type === 'call_ready' || event.type === 'call_ended' || event.type === 'call_status') {
      browser.handleServerEvent(event);
    }
  });

  if (typeof window !== 'undefined') {
    const warm = () => void ensureSeams().catch((error: unknown) => console.warn('[voice] Failed to load call support:', error));
    if (typeof requestIdleCallback === 'function') {
      requestIdleCallback(warm);
    } else {
      setTimeout(warm, 2000);
    }
  }
}
