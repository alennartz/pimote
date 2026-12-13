import { Type as T } from 'typebox';
import { WebSocket } from 'ws';
import { decode } from './wire.js';

const Inspection = T.Object({
  url: T.String(),
  title: T.String(),
  scrollX: T.Number(),
  scrollY: T.Number(),
  elements: T.Array(
    T.Object({
      selector: T.String(),
      text: T.String(),
      tag: T.String(),
      html: T.String(),
      styles: T.Object({ display: T.String(), font: T.String(), color: T.String(), margin: T.String(), padding: T.String(), gap: T.String() }),
      x: T.Number(),
      y: T.Number(),
      width: T.Number(),
      height: T.Number(),
    }),
  ),
});
const Reply = T.Union([
  T.Object({ id: T.Literal(1), result: T.Object({ frameTree: T.Object({ frame: T.Object({ id: T.String() }) }) }) }),
  T.Object({ id: T.Literal(2), result: T.Object({ executionContextId: T.Integer() }) }),
  T.Object({ id: T.Literal(3), result: T.Object({ result: T.Object({ value: Inspection }) }) }),
]);

// Runs in an isolated world so page scripts can't replace DOM methods or read the pick.
function inspectPoint(x: number, y: number) {
  const elements = [];
  const hosts = [];
  let node = document.elementFromPoint(x, y);
  while (node?.shadowRoot) {
    const child = node.shadowRoot.elementFromPoint(x, y);
    if (!child || child === node) {
      break;
    }
    hosts.push(node);
    node = child;
  }
  while (node && elements.length < 24) {
    const { x, y, width, height } = node.getBoundingClientRect();
    const tag = node.localName;
    if (width && height) {
      let selector = '';
      for (let el: Element | null = node; el; el = el.parentElement) {
        let part = el.localName;
        if (el.id) {
          part = '#' + CSS.escape(el.id);
        } else if (el.parentElement) {
          const siblings = Array.from(el.parentElement.children).filter((s) => s.localName === part);
          if (siblings.length > 1) {
            part += `:nth-of-type(${siblings.indexOf(el) + 1})`;
          }
        }
        selector = selector ? `${part} > ${selector}` : part;
        if (el.id || selector.length > 500) {
          break;
        }
      }
      let html = `<${tag}`;
      for (const attr of ['id', 'class', 'role', 'name', 'type', 'aria-label', 'data-testid', 'alt']) {
        const value = node.getAttribute(attr);
        if (value) {
          const escaped = value.slice(0, 150).replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');
          html += ` ${attr}="${escaped}"`;
        }
      }
      html += '>';
      const text = tag !== 'textarea' && tag !== 'input' && 'innerText' in node && typeof node.innerText === 'string' ? node.innerText : '';
      const { display, font, color, margin, padding, gap } = getComputedStyle(node);
      const styles = { display, font: font.slice(0, 150), color, margin, padding, gap };
      elements.push({ selector: selector.slice(-600), text: text.slice(0, 240), tag, html, styles, x, y, width, height });
    }
    node = node.parentElement ?? hosts.pop() ?? null;
  }
  return { url: location.href.slice(0, 8192), title: document.title.slice(0, 500), scrollX, scrollY, elements };
}

export function pageEndpoint(cdpUrl: string, targetId: string) {
  const url = new URL(cdpUrl);
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || !url.port || url.username || url.password || !/^[a-f0-9]+$/i.test(targetId)) {
    throw new Error('Unavailable local target');
  }
  const host = url.hostname === 'localhost' ? '127.0.0.1' : url.hostname;
  return `ws://${host}:${url.port}/devtools/page/${targetId}`;
}

export async function inspect(endpoint: string, x: number, y: number, signal: AbortSignal) {
  const socket = new WebSocket(endpoint, { handshakeTimeout: 2000, maxPayload: 256 * 1024 });
  const close = () => socket.terminate();
  const timer = setTimeout(close, 3000);
  signal.addEventListener('abort', close, { once: true });
  try {
    return await new Promise<T.Static<typeof Inspection>>((resolve, reject) => {
      const command = (id: number, method: string, params = {}) => socket.send(JSON.stringify({ id, method, params }));
      socket.once('error', reject);
      socket.once('close', () => reject(new Error('Target closed')));
      socket.once('open', () => command(1, 'Page.getFrameTree'));
      socket.on('message', (data) => {
        try {
          const reply = decode(Reply, data.toString());
          if (!reply) {
            return reject(new Error('Inspection failed'));
          }
          const { id, result } = reply;
          if (id === 1) {
            command(2, 'Page.createIsolatedWorld', {
              frameId: result.frameTree.frame.id,
              worldName: 'pimote-inspector',
            });
          }
          if (id === 2) {
            command(3, 'Runtime.evaluate', {
              expression: `(${inspectPoint})(${JSON.stringify(x)},${JSON.stringify(y)})`,
              contextId: result.executionContextId,
              returnByValue: true,
            });
          }
          if (id === 3) {
            resolve(result.result.value);
          }
        } catch (error) {
          reject(error);
        }
      });
    });
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', close);
    socket.close();
  }
}
