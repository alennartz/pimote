// @vitest-environment jsdom

import { expect, it, onTestFinished, vi } from 'vitest';
import { createBrowserVoiceCallSeams } from './voice-call-seams.js';

vi.mock('./voice-trace.js', () => ({ voiceTrace: vi.fn() }));

interface IncomingControlFrame {
  v?: number;
  type: string;
  abort_id?: number | string;
  barrier_id?: number;
}

function openCall() {
  vi.useFakeTimers();
  vi.spyOn(HTMLMediaElement.prototype, 'play').mockResolvedValue(undefined);
  vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => {});
  vi.stubGlobal(
    'MediaStream',
    class {
      tracks: Array<MediaStreamTrack> = [];
      getAudioTracks() {
        return this.tracks;
      }
      addTrack(track: MediaStreamTrack) {
        this.tracks.push(track);
      }
    },
  );
  const sent: Array<{ frame: unknown; muted: boolean | undefined }> = [];
  const control = Object.assign(new EventTarget(), {
    readyState: 'open',
    send(data: string) {
      sent.push({ frame: JSON.parse(data), muted: document.querySelector('audio')?.muted });
    },
    close() {
      this.readyState = 'closed';
    },
  });
  const rtc = Object.assign(new EventTarget(), {
    createDataChannel: (label: string) => {
      expect(label).toBe('speechmux-control');
      return control;
    },
    close: vi.fn(),
  });
  vi.stubGlobal(
    'RTCPeerConnection',
    vi.fn(function () {
      return rtc;
    }),
  );
  const onPeerReady = vi.fn();
  const onPeerFailure = vi.fn();
  const peer = createBrowserVoiceCallSeams({ onPeerReady, onPeerFailure }).createPeerConnection();
  onTestFinished(() => {
    peer.close();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });
  return {
    sent,
    onPeerReady,
    onPeerFailure,
    connectIce() {
      Object.assign(rtc, { iceConnectionState: 'connected', connectionState: 'connecting' });
      rtc.dispatchEvent(new Event('iceconnectionstatechange'));
    },
    connectionState(state: RTCPeerConnectionState) {
      Object.assign(rtc, { connectionState: state });
      rtc.dispatchEvent(new Event('connectionstatechange'));
    },
    receive(frame: IncomingControlFrame) {
      control.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ v: 1, ...frame }) }));
    },
    attachAudio() {
      rtc.dispatchEvent(Object.assign(new Event('track'), { track: { kind: 'audio' }, streams: [] }));
      return document.querySelector('audio')!;
    },
  };
}

it('waits for the peer connection, not just ICE, before activating the call', () => {
  const call = openCall();
  call.connectIce();
  expect(call.onPeerReady).not.toHaveBeenCalled();
  call.connectionState('connected');
  expect(call.onPeerReady).toHaveBeenCalledOnce();
  expect(call.onPeerFailure).not.toHaveBeenCalled();
});

it('reports a failed DTLS handshake after ICE succeeds without activating the call', () => {
  const call = openCall();
  call.connectIce();
  call.connectionState('failed');
  expect(call.onPeerFailure).toHaveBeenCalledOnce();
  expect(call.onPeerReady).not.toHaveBeenCalled();
});

it('mutes the receive tail before acknowledging each flush and resumes on the same stream', () => {
  const { sent, receive, attachAudio } = openCall();
  const audio = attachAudio();
  const stream = audio.srcObject;
  receive({ type: 'flush_output', abort_id: 7, barrier_id: 9 });
  expect(sent).toEqual([{ frame: { v: 1, type: 'output_flushed', abort_id: 7, barrier_id: 9 }, muted: true }]);
  vi.advanceTimersByTime(150);
  expect(audio.muted).toBe(false);

  receive({ type: 'interrupt' });
  vi.advanceTimersByTime(80);
  receive({ type: 'flush_output', abort_id: 8, barrier_id: 12 });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toEqual({ frame: { v: 1, type: 'output_flushed', abort_id: 8, barrier_id: 12 }, muted: true });
  vi.advanceTimersByTime(80);
  expect(audio.muted).toBe(true);
  vi.advanceTimersByTime(70);
  expect(audio.muted).toBe(false);
  expect(audio.srcObject).toBe(stream);
  expect(audio.isConnected).toBe(true);
});

it('acknowledges an empty sink without muting the first arriving track', () => {
  const { sent, receive, attachAudio } = openCall();
  receive({ type: 'flush_output', abort_id: 2, barrier_id: 3 });
  expect(sent.map(({ frame }) => frame)).toEqual([{ v: 1, type: 'output_flushed', abort_id: 2, barrier_id: 3 }]);
  expect(attachAudio().muted).toBe(false);
});

it('does not lift a pre-existing mute', () => {
  const { sent, receive, attachAudio } = openCall();
  const audio = attachAudio();
  audio.muted = true;
  receive({ type: 'flush_output', abort_id: 2, barrier_id: 3 });
  expect(sent).toHaveLength(1);
  vi.advanceTimersByTime(150);
  expect(audio.muted).toBe(true);
});

it('does not mute or acknowledge an invalid or uncorrelated flush', () => {
  const { sent, receive, attachAudio } = openCall();
  const audio = attachAudio();
  receive({ v: 2, type: 'flush_output', abort_id: 1, barrier_id: 2 });
  receive({ type: 'flush_output', abort_id: 1 });
  receive({ type: 'flush_output', abort_id: '1', barrier_id: 2 });
  receive({ type: 'flush_output', abort_id: 1, barrier_id: Number.MAX_SAFE_INTEGER + 1 });
  expect(sent).toEqual([]);
  expect(audio.muted).toBe(false);
});
