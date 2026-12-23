import type { PimoteServerMessage } from '@pimote/shared';

export function createFakeWebSocket() {
  return class FakeWebSocket {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSING = 2;
    static readonly CLOSED = 3;

    static readonly instances: Array<FakeWebSocket> = [];

    readyState = FakeWebSocket.CONNECTING;
    onopen: (() => void) | null = null;
    onmessage: ((ev: { data: string }) => void) | null = null;
    onclose: (() => void) | null = null;
    onerror: (() => void) | null = null;
    sent: Array<string> = [];

    constructor(public url: string) {
      FakeWebSocket.instances.push(this);
    }
    receive(message: PimoteServerMessage): void {
      if (!this.onmessage) {
        throw new Error('WebSocket has no message handler');
      }
      this.onmessage({ data: JSON.stringify(message) });
    }
    send(data: string): void {
      this.sent.push(data);
    }
    close(): void {
      this.readyState = FakeWebSocket.CLOSING;
    }
  };
}
