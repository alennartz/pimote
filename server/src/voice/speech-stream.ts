import { randomUUID } from 'node:crypto';
import type { AssistantMessage } from '@earendil-works/pi-ai';
import type { ResidentEvent, SpeechCorrection } from './resident.js';
import type { OutgoingFrame } from './speechmux-client.js';

interface Block {
  id: string;
  index: number;
  emitted: number;
  closed: boolean;
  final?: { timestamp: number; entryId?: string };
}

/** Speechmux can roll back an earlier block even after settlement. Keep block
 * identities, not copies of the conversation, until the next input is delivered. */
export class SpeechStream {
  private readonly timeline: Array<Block> = [];
  private readonly message = new Map<number, Block>();
  private open?: Block;
  private muted = true;
  private releasePending = false;
  private lastSpokenId?: string;
  private cutoff?: { first: number; heard: string };
  private corrected = 0;

  constructor(
    private readonly send: (frame: OutgoingFrame) => void,
    private readonly correct: (changes: Array<SpeechCorrection>) => void,
  ) {}

  delivered(): void {
    this.timeline.length = 0;
    this.message.clear();
    this.open = undefined;
    this.cutoff = undefined;
    this.muted = false;
    this.lastSpokenId = undefined;
    this.releasePending = true;
  }

  freshRun(afterNoise: boolean): void {
    if (afterNoise) {
      this.delivered();
    } else if (!this.muted) {
      // A resident notice can launch a silent run with no caller message.
      this.releasePending = true;
    }
  }

  fail(): void {
    if (!this.muted) {
      this.send({ type: 'error', message: 'Voice request failed' });
    }
  }

  interrupt(): void {
    this.muted = true;
    this.releasePending = false;
  }

  rollback(id: string | undefined, heard: string): void {
    let target = id === undefined ? this.timeline.length - 1 : this.timeline.findIndex((block) => block.id === id);
    // A muted continuation was never a candidate for playback.
    while (id === undefined && target >= 0 && !this.timeline[target].emitted) {
      target--;
    }
    if (id !== undefined && target < 0) {
      return;
    }
    const first = heard ? Math.max(0, target) : 0;
    this.cutoff = { first, heard };
    this.corrected = first;
    this.reconcile();
  }

  private reconcile(): void {
    if (!this.cutoff) {
      return;
    }
    const changes: Array<SpeechCorrection> = [];
    // An interrupted partial only acquires its immutable entry identity at message_end.
    while (this.corrected < this.timeline.length) {
      const block = this.timeline[this.corrected];
      if (!block.final) {
        break;
      }
      changes.push({ ...block.final, contentIndex: block.index, heard: this.corrected === this.cutoff.first ? this.cutoff.heard : '' });
      this.corrected++;
    }
    if (changes.length) {
      this.correct(changes);
    }
  }

  observe(event: ResidentEvent): void {
    // Muting fences output, not observation: a final entry can land after
    // the abort ACK while Speechmux is still calculating the heard prefix.
    switch (event.type) {
      case 'message_start':
        if (event.message.role === 'assistant') {
          this.close();
          this.message.clear();
        }
        break;
      case 'message_update': {
        if (event.message.role !== 'assistant') {
          return;
        }
        const part = event.assistantMessageEvent;
        if ('contentIndex' in part && this.open && this.open.index !== part.contentIndex) {
          const prior = part.partial?.content[this.open.index];
          this.close(prior?.type === 'text' ? prior.text : undefined);
        }
        if (part.type === 'text_delta') {
          this.write(part.contentIndex, part.delta);
        } else if (part.type === 'text_end') {
          this.finish(part.contentIndex, part.content);
        }
        break;
      }
      case 'message_end':
        if (event.message.role === 'assistant') {
          this.finalize(event.message, event.entryId);
        }
        break;
      case 'agent_settled':
        this.close();
        if (!event.aborted && this.releasePending) {
          this.releasePending = false;
          this.send({ type: 'floor_released', speak_id: this.lastSpokenId });
          this.lastSpokenId = undefined;
        }
        break;
      default:
        break;
    }
  }

  private finalize(message: AssistantMessage, entryId?: string): void {
    for (const [index, block] of message.content.entries()) {
      if (block.type === 'text') {
        this.finish(index, block.text);
      }
    }
    this.close();
    for (const block of this.message.values()) {
      block.final = { timestamp: message.timestamp, entryId };
    }
    this.message.clear();
    this.reconcile();
  }

  private write(index: number, text: string): void {
    if (!text || this.message.get(index)?.closed) {
      return;
    }
    if (!this.open) {
      this.open = { id: randomUUID(), index, emitted: 0, closed: false };
      this.message.set(index, this.open);
      this.timeline.push(this.open);
    }
    if (!this.muted) {
      this.releasePending = true;
      this.lastSpokenId = this.open.id;
      this.open.emitted += text.length;
      this.send({ type: 'token', text, speak_id: this.open.id });
    }
  }

  private finish(index: number, text: string): void {
    if (this.message.get(index)?.closed) {
      return;
    }
    if (this.open && this.open.index !== index) {
      this.close();
    }
    this.write(index, text.slice(this.open?.emitted ?? 0));
    this.close();
  }

  private close(final?: string): void {
    const block = this.open;
    if (!block) {
      return;
    }
    if (final) {
      this.write(block.index, final.slice(block.emitted));
    }
    block.closed = true;
    this.open = undefined;
    if (!this.muted) {
      this.send({ type: 'end', speak_id: block.id });
    }
  }
}
