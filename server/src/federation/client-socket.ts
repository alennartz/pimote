import type { EventSocket } from '../conversation-manager.js';
import { isPimoteServerMessageEnvelope } from '../../../shared/dist/index.js';
import { fromOrigin } from './frames.js';

/** Native observers share serialized events, including buffered and batched
 * frames. Only the last hop to an external client uses public conversation IDs. */
export class ClientSocket implements EventSocket {
  constructor(
    private readonly socket: EventSocket & { close(): void },
    readonly localId: string,
  ) {}

  get readyState() {
    return this.socket.readyState;
  }

  send(serialized: string, cb?: (err?: Error) => void): void {
    const event: unknown = JSON.parse(serialized);
    if (!isPimoteServerMessageEnvelope(event) || !('type' in event)) {
      throw new Error('Expected a Pimote event');
    }
    const projected = fromOrigin(this, event);
    this.socket.send(projected === event ? serialized : JSON.stringify(projected), cb);
  }

  close() {
    this.socket.close();
  }
}
