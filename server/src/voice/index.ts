import { randomUUID } from 'node:crypto';
import type { EventBus, ExtensionFactory } from '@earendil-works/pi-coding-agent';
import { resolveUserName } from '../../../shared/dist/index.js';
import { callPrompt } from './call-prompt.js';
import { createPiResident } from './pi-resident.js';
import type { VoiceConversationControl } from './pi-resident.js';
import type { ResidentEvent, SpeechCorrection, VoiceResident } from './resident.js';
import { SpeechStream } from './speech-stream.js';
import { createDefaultSpeechmuxClientFactory } from './speechmux-client.js';
import type { IncomingFrame, OutgoingFrame, SpeechmuxClient, SpeechmuxClientFactory } from './speechmux-client.js';
import { isVoiceActivateMessage, isVoiceDeactivateMessage, VOICE_CALL_STARTED_SENTINEL } from './state-machine.js';
import type { VoiceActivateMessage, VoiceDeactivateMessage } from './state-machine.js';

export function createVoiceExtension(options: { getConversation: () => VoiceConversationControl; speechmuxClientFactory?: SpeechmuxClientFactory }): ExtensionFactory {
  return (pi) => {
    const resident = createPiResident(pi, options.getConversation);
    const dispose = bindResidentVoice(pi.events, resident, options.speechmuxClientFactory);
    pi.on('session_shutdown', dispose);
  };
}

export function bindResidentVoice(bus: EventBus, resident: VoiceResident, connect = createDefaultSpeechmuxClientFactory()): () => void {
  let call: VoiceCall | undefined;
  const offActivate = bus.on('pimote:voice:activate', (data) => {
    if (call || !isVoiceActivateMessage(data)) {
      return;
    }
    call = new VoiceCall(data, resident, (reason) => {
      const message: VoiceDeactivateMessage = { type: 'pimote:voice:deactivate', conversationId: data.conversationId };
      if (reason) {
        message.reason = reason;
      }
      bus.emit(message.type, message);
    });
    call.start(connect);
  });
  const offDeactivate = bus.on('pimote:voice:deactivate', (data) => {
    if (call && isVoiceDeactivateMessage(data) && call.activation.conversationId === data.conversationId) {
      const ending = call;
      call = undefined;
      ending.close();
    }
  });
  const offCancel = bus.on('pimote:voice:cancel-pending', () => call?.cancelPending());
  return () => {
    call?.end();
    // The conversation may have cleared its bus before disposing the adapter.
    call?.close();
    call = undefined;
    offActivate();
    offDeactivate();
    offCancel();
  };
}

// The resident event stream cannot be paused. Bound both tiny deltas and
// final-only messages while the Speechmux writer waits for the network.
const MAX_QUEUED_FRAMES = 512;
const MAX_QUEUED_TEXT_BYTES = 256 * 1024;

class VoiceCall {
  private readonly lifetime = new AbortController();
  private readonly detach: Array<() => void> = [];
  private readonly speech = new SpeechStream(
    (frame) => this.send(frame),
    (changes) => this.correct(changes),
  );
  private socket?: SpeechmuxClient;
  private readonly outgoing: Array<OutgoingFrame> = [];
  private queuedTextBytes = 0;
  private writing = false;
  private inputs = new AbortController();
  private readonly pending = new Set<string>();
  private latest?: string;
  private admission = Promise.resolve();
  private corrections = Promise.resolve();
  private ready = false;
  private settled = false;
  private noise = false;

  constructor(
    readonly activation: VoiceActivateMessage,
    private readonly resident: VoiceResident,
    private readonly notify: (reason?: 'user_hangup') => void,
  ) {}

  start(connect: SpeechmuxClientFactory): void {
    this.submit(this.prepare(connect), true);
  }

  private async prepare(connect: SpeechmuxClientFactory): Promise<string> {
    const { car, queueSnapshot } = this.activation;
    const [snapshot] = await Promise.all([queueSnapshot, this.open(connect)]);
    if (!this.lifetime.signal.aborted) {
      await this.prepareResident();
    }
    if (!this.lifetime.signal.aborted) {
      this.resident.setVoicePrompt(callPrompt({ car: !!car, cwd: this.resident.cwd, queue: snapshot !== undefined }));
      this.ready = true;
    }
    return snapshot === undefined ? VOICE_CALL_STARTED_SENTINEL : `${VOICE_CALL_STARTED_SENTINEL}\n${snapshot}`;
  }

  private async prepareResident(): Promise<void> {
    this.detach.push(this.resident.subscribe((event) => this.observe(event)));
    await this.resident.prepare(this.lifetime.signal, this.activation.voiceModel);
  }

  private async open(connect: SpeechmuxClientFactory): Promise<void> {
    // Yield even for a preconnected socket so its buffered frames enter admission after the greeting.
    const socket = await (this.activation.socket ?? connect({ wsUrl: this.activation.speechmuxWsUrl }));
    if (this.lifetime.signal.aborted) {
      socket.close();
      return;
    }
    this.socket = socket;
    // Both registrations can synchronously drain events from before attachment.
    const offDisconnect = socket.onDisconnect(() => this.end());
    const offFrame = socket.onFrame((frame) => this.receive(frame));
    if (this.lifetime.signal.aborted) {
      offFrame();
      offDisconnect();
      return;
    }
    this.detach.push(offFrame, offDisconnect);
  }

  private submit(content: string | Promise<string>, greeting = false): void {
    const id = randomUUID();
    this.latest = id;
    const { signal } = this.inputs;
    this.admission = this.admission
      .then(async () => {
        const text = await content;
        if (signal.aborted) {
          return;
        }
        await this.corrections;
        if (!signal.aborted) {
          this.pending.add(id);
          await this.resident.submit({ id, text, greeting, username: resolveUserName(this.activation.username) }, signal);
        }
      })
      .catch((error: unknown) => {
        if (!signal.aborted || !this.ready) {
          this.fail(error);
        }
      });
  }

  private observe(event: ResidentEvent): void {
    if (!this.ready) {
      return;
    }
    if (event.type === 'agent_start' && this.settled) {
      this.settled = false;
      if (!this.latest && !this.pending.size) {
        this.speech.freshRun(this.noise);
      }
    }
    if (event.type === 'agent_settled') {
      this.settled = true;
    }
    if (event.type === 'message_start') {
      const id = event.clientMessageId ?? event.submission?.id;
      if (id && this.pending.delete(id) && this.latest === id) {
        this.latest = undefined;
        this.noise = false;
        this.settled = false;
        this.speech.delivered();
      }
    }
    if (event.type === 'agent_end' && !event.willRetry) {
      const last = event.messages.at(-1);
      if (last?.role === 'assistant' && last.stopReason === 'error') {
        this.speech.fail();
        this.end();
        return;
      }
    }
    this.speech.observe(event);
  }

  private correct(changes: Array<SpeechCorrection>): void {
    // Start the edit in the message_end callback, before the resident builds
    // another request. Admission also waits for any outstanding writes.
    const edit = this.resident.reconcile(changes);
    this.corrections = Promise.all([this.corrections, edit]).then(
      () => {},
      (error: unknown) => this.fail(error),
    );
  }

  private interrupt(): void {
    this.latest = undefined;
    this.noise = false;
    this.speech.interrupt();
    this.outgoing.length = 0;
    this.queuedTextBytes = 0;
  }

  private receive(frame: IncomingFrame): void {
    if (this.lifetime.signal.aborted) {
      return;
    }
    this.interrupt();
    switch (frame.type) {
      case 'abort':
        this.noise = frame.reason === 'user_speaking';
        // Bypass ordinary backpressure and acknowledge before doing any history work.
        void this.write({ type: 'abort_ack', abort_id: frame.abort_id, ok: true });
        if (frame.reason === 'session_closed') {
          // Speechmux can reuse this transport for a different caller. WebSocket
          // close flushes the ACK, but detach immediately to fence later frames.
          this.end();
        } else {
          this.resident.interrupted?.('abort', '');
        }
        break;
      case 'rollback':
        this.speech.rollback(frame.speak_id || undefined, frame.heard_text);
        this.resident.interrupted?.('rollback', frame.heard_text);
        break;
      case 'user':
        if (this.activation.car && /^(?:pimote(?:[,.]\s*|\s+))?(?:hang\s+up|end\s+(?:the\s+)?call)[.!?]*$/i.test(frame.text.trim())) {
          this.end('user_hangup');
        } else {
          this.submit(frame.text);
        }
        break;
    }
  }

  private send(frame: OutgoingFrame): void {
    if (this.writing) {
      if (frame.type === 'token') {
        this.queuedTextBytes += Buffer.byteLength(frame.text);
        // Preserve provider deltas unless a stalled writer exhausts the frame budget.
        const last = this.outgoing.at(-1);
        if (this.outgoing.length >= MAX_QUEUED_FRAMES - 2 && last?.type === 'token' && last.speak_id === frame.speak_id && this.queuedTextBytes <= MAX_QUEUED_TEXT_BYTES) {
          last.text += frame.text;
          return;
        }
      }
      if (this.outgoing.length >= MAX_QUEUED_FRAMES || this.queuedTextBytes > MAX_QUEUED_TEXT_BYTES) {
        this.fail(new Error('Speechmux output backlog exceeded'));
        return;
      }
      this.outgoing.push(frame);
      return;
    }
    const drain = this.write(frame);
    if (drain) {
      this.writing = true;
      void drain.then(() => {
        this.writing = false;
        while (!this.writing) {
          const next = this.outgoing.shift();
          if (!next) {
            break;
          }
          if (next.type === 'token') {
            this.queuedTextBytes -= Buffer.byteLength(next.text);
          }
          this.send(next);
        }
      });
    }
  }

  private write(frame: OutgoingFrame): Promise<void> | undefined {
    try {
      return this.socket?.send(frame)?.catch((error: unknown) => this.fail(error));
    } catch (error) {
      this.fail(error);
      return undefined;
    }
  }

  cancelPending(): void {
    this.interrupt();
    this.inputs.abort();
    this.inputs = new AbortController();
    for (const id of this.pending) {
      this.resident.withdraw(id);
    }
    this.pending.clear();
  }

  private fail(error: unknown): void {
    if (!this.lifetime.signal.aborted) {
      console.warn('[voice] call failed', error);
      this.end();
    }
  }

  end(reason?: 'user_hangup'): void {
    if (!this.lifetime.signal.aborted) {
      this.notify(reason);
    }
  }

  close(): void {
    this.ready = false;
    this.lifetime.abort();
    for (const off of this.detach) {
      off();
    }
    this.cancelPending();
    this.socket?.close();
    this.socket = undefined;
    this.resident.setVoicePrompt(undefined);
  }
}
