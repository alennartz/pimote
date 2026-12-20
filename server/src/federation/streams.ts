import { Duplex } from 'node:stream';
import { WebSocket } from 'ws';

// One binary message = opcode, uint32 BE stream ID, payload. Dialers open
// odd IDs, listeners even. IDs never repeat during a connection.
enum Frame {
  Open = 1,
  Data,
  Credit,
  End,
  Reset,
}

const HEADER = 5;
const MAX_PATH = 8192;
const MAX_STREAMS = 128;
const MAX_DATA = 16 * 1024;
const WINDOW = 16;
const MAX_QUEUED = 1024;

type Done = (error?: Error | null) => void;
type Send = (type: Frame, data?: Buffer, done?: Done) => void;

function decodePath(payload: Buffer): ReadonlyArray<string> | undefined {
  if (payload.length > MAX_PATH) {
    return;
  }
  try {
    const path: unknown = JSON.parse(payload.toString());
    if (Array.isArray(path) && path.length && path.every((id) => typeof id === 'string')) {
      return path;
    }
  } catch {
    return;
  }
}

export class Streams {
  private readonly active = new Map<number, Tunnel>();
  private next: number;
  private lastRemote = 0;
  private queued = 0;
  private closed = false;

  constructor(
    private readonly socket: WebSocket,
    dialer: boolean,
    private readonly incoming: (stream: Duplex, path: ReadonlyArray<string>) => void,
  ) {
    this.next = dialer ? 1 : 2;
    socket.on('message', (raw, binary) => {
      if (!binary || this.closed) {
        return;
      }
      this.receive(Array.isArray(raw) ? Buffer.concat(raw) : Buffer.isBuffer(raw) ? raw : Buffer.from(raw));
    });
    socket.once('close', () => this.close());
    socket.once('error', () => this.close());
  }

  open(path: ReadonlyArray<string>): Duplex {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN) {
      throw new Error('Federation link is offline');
    }
    if (this.next > 0xff_ff_ff_ff || this.active.size >= MAX_STREAMS) {
      throw new Error('Federation stream limit reached');
    }
    const payload = Buffer.from(JSON.stringify(path));
    if (!path.length || payload.length > MAX_PATH) {
      throw new Error('Invalid federation path');
    }
    const id = this.next;
    this.next += 2;
    const stream = this.create(id);
    this.send(id, Frame.Open, payload);
    return stream;
  }

  private create(id: number) {
    const stream = new Tunnel(
      (type, data, done) => this.send(id, type, data, done),
      () => this.active.delete(id),
    );
    this.active.set(id, stream);
    return stream;
  }

  private receive(frame: Buffer) {
    if (frame.length < HEADER) {
      return;
    }
    const type = frame[0];
    const id = frame.readUInt32BE(1);
    const data = frame.subarray(HEADER);
    if (type === Frame.Open) {
      if (id <= this.lastRemote || id % 2 === this.next % 2) {
        return;
      }
      this.lastRemote = id;
      const path = decodePath(data);
      if (!path || this.active.size >= MAX_STREAMS) {
        this.send(id, Frame.Reset);
        return;
      }
      this.incoming(this.create(id), path);
      return;
    }
    // A reset may cross data or credits already in flight.
    this.active.get(id)?.receive(type, data);
  }

  private send(id: number, type: Frame, data?: Buffer, done?: Done) {
    if (this.closed || this.socket.readyState !== WebSocket.OPEN || this.queued >= MAX_QUEUED) {
      this.close();
      done?.(new Error('Federation link is offline'));
      return;
    }
    const frame = Buffer.allocUnsafe(HEADER + (data?.length ?? 0));
    frame[0] = type;
    frame.writeUInt32BE(id, 1);
    data?.copy(frame, HEADER);
    this.queued++;
    this.socket.send(frame, (error) => {
      this.queued--;
      if (error) {
        this.close();
      }
      done?.(error);
    });
  }

  private close() {
    if (this.closed) {
      return;
    }
    this.closed = true;
    for (const stream of this.active.values()) {
      stream.reset();
    }
    if (this.socket.readyState === WebSocket.OPEN) {
      this.socket.terminate();
    }
  }
}

class Tunnel extends Duplex {
  private outbound = WINDOW;
  private inbound = WINDOW;
  private remoteEnded = false;
  private remoteReset = false;
  private pending?: { data: Buffer; done: Done; sending: boolean };
  private timer?: NodeJS.Timeout;

  constructor(
    private readonly send: Send,
    private readonly release: () => void,
  ) {
    // Even a single unread byte must prevent _read from granting more frames.
    super({ readableHighWaterMark: 1 });
    // A reset may precede HTTP attaching its socket listeners, or arrive
    // between the HTTP parser detaching and an upgrade taking ownership.
    this.on('error', () => {});
  }

  setTimeout(ms: number, callback?: () => void) {
    clearTimeout(this.timer);
    this.timer = ms ? setTimeout(() => this.emit('timeout'), ms).unref() : undefined;
    if (callback) {
      if (ms) {
        this.once('timeout', callback);
      } else {
        this.off('timeout', callback);
      }
    }
    return this;
  }

  reset() {
    this.remoteReset = true;
    this.destroy(new Error('Federation stream reset'));
  }

  receive(type: Frame, data: Buffer) {
    if (type === Frame.Data && data.length && data.length <= MAX_DATA && this.inbound && !this.remoteEnded) {
      this.inbound--;
      this.timer?.refresh();
      this.push(data);
    } else if (type === Frame.Credit && !data.length && this.outbound <= WINDOW / 2) {
      this.outbound += WINDOW / 2;
      this.flush();
    } else if (type === Frame.End && !data.length && !this.remoteEnded) {
      this.remoteEnded = true;
      this.push(null);
    } else if (type === Frame.Reset) {
      this.reset();
    } else {
      this.destroy(new Error('Invalid federation stream frame'));
    }
  }

  // Credits count frames, not bytes, so even tiny writes have a bounded
  // queue. Only replenish when the reader demands more, never on arrival.
  override _read() {
    if (!this.remoteEnded && this.inbound <= WINDOW / 2) {
      this.inbound += WINDOW / 2;
      this.send(Frame.Credit);
    }
  }

  override _write(data: Buffer, _encoding: BufferEncoding, done: Done) {
    if (!data.length) {
      return done();
    }
    this.pending = { data, done, sending: false };
    this.flush();
  }

  private flush() {
    const write = this.pending;
    if (!write || write.sending || !this.outbound) {
      return;
    }
    write.sending = true;
    this.outbound--;
    this.timer?.refresh();
    this.send(Frame.Data, write.data.subarray(0, MAX_DATA), (error) => {
      if (this.destroyed) {
        return;
      }
      write.data = write.data.subarray(MAX_DATA);
      write.sending = false;
      if (!error && write.data.length) {
        this.flush();
      } else {
        this.pending = undefined;
        write.done(error);
      }
    });
  }

  override _final(done: Done) {
    this.send(Frame.End, undefined, done);
  }

  override _destroy(error: Error | null, done: Done) {
    clearTimeout(this.timer);
    this.release();
    if (!this.remoteReset && !(this.remoteEnded && this.writableFinished)) {
      this.send(Frame.Reset);
    }
    this.pending?.done(error ?? new Error('Federation stream closed'));
    this.pending = undefined;
    done(error);
  }
}
