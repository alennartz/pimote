import type { Card } from '../../shared/dist/index.js';
import type { PanelMessage } from '@pimote/sdk';

export type { PanelMessage };

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isUnknownArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function isCardColor(value: unknown): value is NonNullable<Card['color']> {
  return value === 'accent' || value === 'active' || value === 'success' || value === 'warning' || value === 'error' || value === 'muted';
}

function isBodySectionStyle(value: unknown): value is NonNullable<Card['body']>[number]['style'] {
  return value === 'text' || value === 'code' || value === 'secondary';
}

/**
 * Validate a card and copy only the fields in the SDK Card schema.
 *
 * This function reads untrusted values inside the caller's try/catch. It uses
 * indexed array access instead of iterators, and never retains an extension
 * object or array reference.
 */
function snapshotCard(value: unknown): Card | null {
  try {
    if (!isObject(value)) {
      return null;
    }

    const id = 'id' in value ? value.id : undefined;
    if (typeof id !== 'string') {
      return null;
    }

    const headerValue = 'header' in value ? value.header : undefined;
    if (!isObject(headerValue)) {
      return null;
    }
    const header = headerValue;
    const title = 'title' in header ? header.title : undefined;
    if (typeof title !== 'string') {
      return null;
    }

    const snapshot: Card = { id, header: { title } };

    const color = 'color' in value ? value.color : undefined;
    if (color !== undefined) {
      if (!isCardColor(color)) {
        return null;
      }
      snapshot.color = color;
    }

    const tag = 'tag' in header ? header.tag : undefined;
    if (tag !== undefined) {
      if (typeof tag !== 'string') {
        return null;
      }
      snapshot.header.tag = tag;
    }

    const body = 'body' in value ? value.body : undefined;
    if (body !== undefined) {
      if (!isUnknownArray(body)) {
        return null;
      }
      const bodySnapshot: NonNullable<Card['body']> = [];
      for (let index = 0; index < body.length; index++) {
        const section = body[index];
        if (!isObject(section)) {
          return null;
        }
        const content = 'content' in section ? section.content : undefined;
        const style = 'style' in section ? section.style : undefined;
        if (typeof content !== 'string' || !isBodySectionStyle(style)) {
          return null;
        }
        bodySnapshot.push({ content, style });
      }
      snapshot.body = bodySnapshot;
    }

    const footer = 'footer' in value ? value.footer : undefined;
    if (footer !== undefined) {
      if (!isUnknownArray(footer)) {
        return null;
      }
      const footerSnapshot: Array<string> = [];
      for (let index = 0; index < footer.length; index++) {
        const line = footer[index];
        if (typeof line !== 'string') {
          return null;
        }
        footerSnapshot.push(line);
      }
      snapshot.footer = footerSnapshot;
    }

    const href = 'href' in value ? value.href : undefined;
    if (href !== undefined) {
      if (typeof href !== 'string') {
        return null;
      }
      snapshot.href = href;
    }

    return snapshot;
  } catch {
    return null;
  }
}

/**
 * Process an untrusted panel bus message and update the panel state map.
 * - 'cards' messages replace the card list for that namespace.
 * - 'clear' messages remove the namespace entirely.
 *
 * A message is accepted only after all of its cards pass validation and are
 * copied into server-owned snapshots. Invalid messages leave existing state
 * unchanged.
 */
export function applyPanelMessage(panelState: Map<string, Array<Card>>, message: unknown): boolean {
  try {
    if (!isObject(message)) {
      return false;
    }

    const type = 'type' in message ? message.type : undefined;
    const namespace = 'namespace' in message ? message.namespace : undefined;
    if (typeof namespace !== 'string') {
      return false;
    }

    if (type === 'clear') {
      panelState.delete(namespace);
      return true;
    }

    if (type !== 'cards') {
      return false;
    }
    const cards = 'cards' in message ? message.cards : undefined;
    if (!Array.isArray(cards)) {
      return false;
    }

    const snapshots: Array<Card> = [];
    for (let index = 0; index < cards.length; index++) {
      const snapshot = snapshotCard(cards[index]);
      if (!snapshot) {
        return false;
      }
      snapshots.push(snapshot);
    }

    panelState.set(namespace, snapshots);
    return true;
  } catch {
    return false;
  }
}

/**
 * Merge all namespaces into a flat card list for sending to the client.
 * Order: namespaces in insertion order, cards within each namespace in array order.
 * Skips namespaces with empty card arrays.
 * Card IDs are prefixed with the namespace to prevent collisions across extensions.
 */
export function getMergedPanelCards(panelState: Map<string, Array<Card>>): Array<Card> {
  const result: Array<Card> = [];
  for (const [namespace, cards] of panelState.entries()) {
    for (const card of cards) {
      result.push({ ...card, id: `${namespace}:${card.id}` });
    }
  }
  return result;
}
