import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { IncomingMessage, ServerResponse, OutgoingHttpHeaders } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as pause } from 'node:timers/promises';

interface Endpoint {
  url: string;
  embedded: boolean;
}

interface RecordFile extends Endpoint {
  key: string;
}

export interface ServerLease {
  publish(endpoint: Endpoint): void;
  verify(req: IncomingMessage, res: ServerResponse): boolean;
  release(): void;
}

type Role = 'server' | 'desktop';
const probe = '/.well-known/pimote-instance';
const random = () => randomBytes(32).toString('hex');

function recordPath(state: string, role: Role) {
  return join(state, `${role}.instance.json`);
}

// SQLite owns the OS lock for the lifetime of the transaction, including across
// aliases of the directory. Never unlink the lock file, even after a crash.
function lock(state: string, role: Role) {
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(state, `${role}.lock.sqlite`));
  try {
    db.exec('BEGIN EXCLUSIVE');
    rmSync(recordPath(state, role), { force: true });
    return db;
  } catch (error) {
    db.close();
    if (error instanceof Error && 'errcode' in error && error.errcode === 5) {
      return null;
    }
    throw error;
  }
}

function isLocal(url: string) {
  return /^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(url) && Number(url.split(':')[2]) <= 65_535;
}

function sign(key: string, data: string) {
  return createHmac('sha256', key).update(data).digest('hex');
}

function matches(actual: unknown, expected: string) {
  return typeof actual === 'string' && /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

function lease(state: string, role: Role, db: DatabaseSync) {
  const file = recordPath(state, role);
  const key = random();
  const owner = { active: true };
  return {
    key,
    publish({ url, embedded }: Endpoint) {
      if (!owner.active || !isLocal(url)) {
        throw new Error('Invalid Pimote instance endpoint');
      }
      const temp = `${file}.${random()}`;
      writeFileSync(temp, JSON.stringify({ url, embedded, key }), { mode: 0o600, flag: 'wx' });
      renameSync(temp, file);
    },
    verify(req: IncomingMessage, res: ServerResponse) {
      if (req.url !== probe) {
        return false;
      }
      const challenge = req.headers['x-pimote-challenge'];
      if (!owner.active || req.method !== 'GET' || typeof challenge !== 'string' || !/^[a-f0-9]{64}$/.test(challenge)) {
        res.writeHead(404).end();
      } else {
        res.writeHead(204, { 'cache-control': 'no-store', 'x-pimote-proof': sign(key, `probe:${challenge}`) }).end();
      }
      return true;
    },
    release() {
      if (!owner.active) {
        return;
      }
      owner.active = false;
      try {
        rmSync(file, { force: true });
      } finally {
        db.close();
      }
    },
  };
}

function readRecord(state: string, role: Role): RecordFile | null {
  try {
    const value: unknown = JSON.parse(readFileSync(recordPath(state, role), 'utf8'));
    if (typeof value !== 'object' || !value || !('url' in value) || !('embedded' in value) || !('key' in value)) {
      return null;
    }
    const { url, embedded, key } = value;
    if (typeof url !== 'string' || !isLocal(url) || typeof embedded !== 'boolean' || typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
      return null;
    }
    return { url, embedded, key };
  } catch (error) {
    if (error instanceof SyntaxError || (error instanceof Error && 'code' in error && error.code === 'ENOENT')) {
      return null;
    }
    throw error;
  }
}

// No redirects or proxies: neither a launch URL nor its signature should leave loopback.
function exchange(record: RecordFile, intent?: string | null) {
  const challenge = random();
  const headers: OutgoingHttpHeaders = { 'x-pimote-challenge': challenge };
  if (intent !== undefined) {
    const encoded = Buffer.from(JSON.stringify(intent)).toString('base64url');
    headers['x-pimote-intent'] = encoded;
    headers['x-pimote-signature'] = sign(record.key, `open:${challenge}:${encoded}`);
  }
  return new Promise<void>((resolve, reject) => {
    const req = request(
      record.url + probe,
      {
        method: intent === undefined ? 'GET' : 'POST',
        headers,
        agent: false,
        signal: AbortSignal.timeout(2000),
      },
      (res) => {
        res.resume();
        const proof = sign(record.key, `${intent === undefined ? 'probe' : 'accepted'}:${challenge}`);
        if (res.statusCode === 204 && matches(res.headers['x-pimote-proof'], proof)) {
          resolve();
        } else {
          reject(new Error('Pimote instance verification failed'));
        }
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function discover(state: string, role: Role) {
  const deadline = Date.now() + 15_000;
  do {
    const free = lock(state, role);
    if (free) {
      free.close();
      return null;
    }
    const record = readRecord(state, role);
    if (record) {
      try {
        await exchange(record);
        return record;
      } catch (error) {
        // The owner may have exited or been replaced during the probe.
        await pause(100);
        if (readRecord(state, role)?.key === record.key) {
          throw error;
        }
      }
    }
    await pause(50);
  } while (Date.now() < deadline);
  throw new Error(`Pimote ${role} did not become ready in ${state}`);
}

export async function acquireServer(state: string): Promise<ServerLease | null> {
  const db = lock(state, 'server');
  return db && lease(state, 'server', db);
}

export async function discoverServer(state: string): Promise<Endpoint | null> {
  const record = await discover(state, 'server');
  return record && { url: record.url, embedded: record.embedded };
}

type Receive = (intent: string | null) => void | Promise<void>;

async function forward(req: IncomingMessage, res: ServerResponse, key: string, receive: Receive) {
  const challenge = req.headers['x-pimote-challenge'];
  const encoded = req.headers['x-pimote-intent'];
  if (
    req.url !== probe ||
    req.method !== 'POST' ||
    typeof challenge !== 'string' ||
    typeof encoded !== 'string' ||
    !matches(req.headers['x-pimote-signature'], sign(key, `open:${challenge}:${encoded}`))
  ) {
    res.writeHead(403).end();
    return;
  }
  try {
    const intent: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString());
    if (intent !== null && typeof intent !== 'string') {
      throw new Error('Invalid launch intent');
    }
    await receive(intent);
    res.writeHead(204, { 'x-pimote-proof': sign(key, `accepted:${challenge}`) }).end();
  } catch {
    res.writeHead(500).end();
  }
}

export async function acquireDesktop(state: string, intent: string | null, receive: Receive): Promise<{ release(): void } | null> {
  const db = lock(state, 'desktop');
  if (!db) {
    const primary = await discover(state, 'desktop');
    if (!primary) {
      return acquireDesktop(state, intent, receive);
    }
    await exchange(primary, intent);
    return null;
  }
  const owner = lease(state, 'desktop', db);
  const http = createServer((req, res) => {
    if (req.method === 'GET' && owner.verify(req, res)) {
      return;
    }
    void forward(req, res, owner.key, receive);
  });
  const release = () => {
    http.close();
    owner.release();
  };
  try {
    await new Promise<void>((resolve, reject) => {
      http.once('error', reject);
      http.listen(0, '127.0.0.1', resolve);
    });
    const address = http.address();
    if (!address || typeof address === 'string') {
      throw new Error('No desktop listener');
    }
    owner.publish({ url: `http://127.0.0.1:${address.port}`, embedded: false });
    return { release };
  } catch (error) {
    release();
    throw error;
  }
}
