import { isPromise } from 'node:util/types';
import type { SpeechmuxClient } from './speechmux-client.js';

export interface VoiceActivateMessage {
  type: 'pimote:voice:activate';
  sessionId: string;
  speechmuxWsUrl: string;
  username?: string;
  car?: boolean;
  voiceModel?: string;
  queueSnapshot?: Promise<string>;
  socket?: SpeechmuxClient;
}

export interface VoiceDeactivateMessage {
  type: 'pimote:voice:deactivate';
  sessionId: string;
  reason?: 'user_hangup';
}

export function isVoiceActivateMessage(data: unknown): data is VoiceActivateMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'pimote:voice:activate' &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    'speechmuxWsUrl' in data &&
    typeof data.speechmuxWsUrl === 'string' &&
    (!('username' in data) || typeof data.username === 'string') &&
    (!('car' in data) || typeof data.car === 'boolean') &&
    (!('voiceModel' in data) || typeof data.voiceModel === 'string') &&
    (!('queueSnapshot' in data) || data.queueSnapshot === undefined || isPromise(data.queueSnapshot))
  );
}

export function isVoiceDeactivateMessage(data: unknown): data is VoiceDeactivateMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    'type' in data &&
    data.type === 'pimote:voice:deactivate' &&
    'sessionId' in data &&
    typeof data.sessionId === 'string' &&
    (!('reason' in data) || data.reason === 'user_hangup')
  );
}

export const VOICE_CALL_STARTED_SENTINEL = '<voice_call_started/>';
