import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { Type as T } from 'typebox';
import { decode } from '../wire.js';
import { WebSocket } from 'ws';
import { pageEndpoint } from '../inspection.js';

// Fixed by the public key in the bundled extension manifest.
const scope = 'chrome-extension://khlohdjhohganmmlnkobkogedjafpfig/';

const Targets = T.Array(T.Object({ id: T.String(), type: T.String(), url: T.String() }));
const Reply = T.Union([
  T.Object({ id: T.Literal(1), result: T.Object({}) }),
  T.Object({ id: T.Enum([2, 3]), result: T.Object({ result: T.Object({ value: T.Literal(true) }) }) }),
  T.Object({ method: T.Literal('Runtime.bindingCalled'), params: T.Object({ name: T.Literal('pimoteSecurityKey'), payload: T.String() }) }),
  T.Object({ method: T.Literal('Inspector.workerScriptLoaded') }),
]);

async function findWorker(cdpUrl: string, target: string, signal: AbortSignal) {
  const endpoint = pageEndpoint(cdpUrl, target);
  const page = new WebSocket(endpoint, { handshakeTimeout: 2000 });
  const failed = new AbortController();
  page.once('error', () => failed.abort());
  page.once('close', () => failed.abort());
  const startup = AbortSignal.any([signal, failed.signal, AbortSignal.timeout(5000)]);
  try {
    await once(page, 'open', { signal: startup });
    page.send(JSON.stringify({ id: 1, method: 'ServiceWorker.enable' }));
    page.send(JSON.stringify({ id: 2, method: 'ServiceWorker.startWorker', params: { scopeURL: scope } }));
    const directory = new URL('/json/list', endpoint);
    directory.protocol = 'http:';
    for (let attempt = 0; attempt < 12; attempt++) {
      const response = await fetch(directory, { signal: startup, redirect: 'error' });
      const targets = decode(Targets, await response.text());
      const worker = targets?.find((entry) => entry.type === 'service_worker' && entry.url === `${scope}proxy.js`);
      if (worker) {
        return pageEndpoint(cdpUrl, worker.id);
      }
      await delay(100, undefined, { signal: startup });
    }
    throw new Error('Missing security key extension');
  } finally {
    page.close();
  }
}

export async function forwardSignIn(cdpUrl: string, target: string, signal: AbortSignal, ready: () => void, approve: (details: string) => Promise<string>) {
  const id = JSON.stringify(randomUUID());
  const endpoint = await findWorker(cdpUrl, target, signal);
  signal.throwIfAborted();
  const worker = new WebSocket(endpoint, { handshakeTimeout: 2000, maxPayload: 256 * 1024 });
  const command = (seq: number, method: string, params: { name: string } | { expression: string; awaitPromise: boolean; returnByValue: boolean }) =>
    worker.send(JSON.stringify({ id: seq, method, params }));
  const evaluate = (seq: number, expression: string) => command(seq, 'Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  const done = new AbortController();
  const completion = new Promise<void>((resolve, reject) => {
    const fail = () => reject(new Error('Security key forwarding interrupted'));
    signal.addEventListener('abort', fail, { once: true, signal: done.signal });
    worker.once('error', fail);
    worker.once('close', fail);
    worker.once('open', () => command(1, 'Runtime.addBinding', { name: 'pimoteSecurityKey' }));
    worker.on('message', (data) => {
      if (done.signal.aborted || signal.aborted) {
        return;
      }
      try {
        const reply = decode(Reply, data.toString());
        if (!reply) {
          return fail();
        }
        if ('id' in reply) {
          if (reply.id === 1) {
            evaluate(2, `begin(${id})`);
          } else if (reply.id === 2) {
            ready();
          } else {
            resolve();
          }
          return;
        }
        if (reply.method === 'Runtime.bindingCalled') {
          const details = reply.params.payload;
          if (details === 'cancel') {
            return fail();
          }
          void approve(details)
            .then((response) => {
              if (!signal.aborted && worker.readyState === WebSocket.OPEN) {
                evaluate(3, `finish(${id},${JSON.stringify(response)})`);
              }
            })
            .catch(reject);
        }
      } catch {
        fail();
      }
    });
  });
  try {
    await completion;
  } catch (error) {
    if (worker.readyState === WebSocket.OPEN) {
      evaluate(4, `finish(${id})`);
    }
    throw error;
  } finally {
    done.abort();
    worker.close();
  }
}
