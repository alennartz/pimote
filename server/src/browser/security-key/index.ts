import { approvalServer } from './approvals.js';
import { forwardSignIn } from './chromium.js';

interface Viewer {
  name: string;
  namespace: string;
  signal: AbortSignal;
  send(message: { type: 'security_key'; state: 'available' | 'starting' | 'ready' | 'pending'; url?: string; origin?: string } | { type: 'error'; message: string }): void;
  getCdpUrl(): Promise<string>;
}

export type SecurityKeys = ReturnType<typeof securityKeys>;

export function securityKeys() {
  const configured = process.env.PIMOTE_SECURITY_KEY_ORIGIN;
  if (!configured) {
    return;
  }
  const origin = new URL(configured);
  const port = Number(process.env.PIMOTE_SECURITY_KEY_PORT ?? 7511);
  if (
    origin.protocol !== 'https:' ||
    ![origin.origin, origin.href].includes(configured) ||
    origin.href !== `${origin.origin}/` ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65_535
  ) {
    throw new Error('Expected a dedicated HTTPS origin in PIMOTE_SECURITY_KEY_ORIGIN and a valid PIMOTE_SECURITY_KEY_PORT');
  }
  const approvals = approvalServer(origin);
  const claimed = new Set<string>();
  return {
    host: origin.host,
    start: () => approvals.start(port),
    close: () => approvals.close(),
    viewer(viewer: Viewer) {
      const key = `${viewer.namespace}/${viewer.name}`;
      const available = () => viewer.send({ type: 'security_key', state: 'available' });
      available();
      let active: AbortController | undefined;
      let target = '';
      let pageOrigin = '';

      async function start(controller: AbortController, tab: string, site: string) {
        claimed.add(key);
        const signal = AbortSignal.any([controller.signal, viewer.signal, AbortSignal.timeout(120_000)]);
        let pending: ReturnType<typeof approvals.request> | undefined;
        let complete = false;
        viewer.send({ type: 'security_key', state: 'starting' });
        try {
          const cdpUrl = await viewer.getCdpUrl();
          signal.throwIfAborted();
          await forwardSignIn(
            cdpUrl,
            tab,
            signal,
            () => {
              if (!pending) {
                viewer.send({ type: 'security_key', state: 'ready' });
              }
            },
            (details) => {
              signal.throwIfAborted();
              if (pending) {
                throw new Error('Duplicate request');
              }
              pending = approvals.request(viewer.name, site, details);
              viewer.send({ type: 'security_key', state: 'pending', origin: site, url: pending.url });
              return pending.response;
            },
          );
          complete = true;
        } catch {
          if (!controller.signal.aborted && !viewer.signal.aborted) {
            viewer.send({
              type: 'error',
              message: signal.aborted
                ? 'Security key forwarding timed out.'
                : 'Security key sign-in did not complete. Check the active site and the remote Chromium extension, then try again.',
            });
          }
        } finally {
          pending?.close(complete);
          active = undefined;
          claimed.delete(key);
          available();
        }
      }

      return {
        page(nextTarget: string | undefined, url: string) {
          const nextOrigin = URL.parse(url)?.origin ?? '';
          if ((nextTarget !== undefined && nextTarget !== target) || nextOrigin !== pageOrigin) {
            active?.abort();
          }
          if (nextTarget !== undefined) {
            target = nextTarget;
          }
          pageOrigin = nextOrigin;
        },
        enable(enabled: boolean) {
          if (!enabled) {
            return active?.abort();
          }
          if (active) {
            return;
          }
          if (claimed.has(key) || !target || !pageOrigin.startsWith('https://')) {
            viewer.send({ type: 'error', message: claimed.has(key) ? 'Another viewer is forwarding a security key.' : 'Open the HTTPS sign-in page first.' });
            return available();
          }
          active = new AbortController();
          void start(active, target, pageOrigin);
        },
      };
    },
  };
}
