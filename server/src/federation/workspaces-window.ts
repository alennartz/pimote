import type { Frame, Origin } from './wire.js';

export function windowOf(command: { offset?: unknown; limit?: unknown }) {
  const { offset, limit } = command;
  const start = typeof offset === 'number' && Number.isFinite(offset) ? Math.max(0, Math.trunc(offset)) : 0;
  const size = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.trunc(limit))) : 100;
  return { start, end: start + size };
}

type Read<T> = { data: T } | { failure: Frame };

export async function checked<T>(pending: Promise<Frame>, valid: (value: unknown) => value is T): Promise<Read<T>> {
  const reply = await pending;
  if (!reply.success) {
    return { failure: reply };
  }
  return valid(reply.data) ? { data: reply.data } : { failure: { success: false, error: 'Invalid workspace response' } };
}

export async function aggregate<T>(
  origins: Array<Origin>,
  read: (origin: Origin) => Promise<Read<T>>,
  combine: (parts: Array<{ origin: Origin; data: T }>) => Frame,
): Promise<Frame> {
  const replies = await Promise.all(origins.map(read));
  const parts = replies.flatMap((reply, i) => ('data' in reply ? [{ origin: origins[i], data: reply.data }] : []));
  if (!parts.length) {
    const first = replies[0];
    return first && 'failure' in first ? first.failure : { success: false, error: 'No workspace sources available' };
  }
  return { success: true, data: combine(parts) };
}

/** A global window ending at N can need up to N rows from each origin. Each
 * origin caps a single read at 200, independently of the size of its listing. */
export async function prefix<T, R>(
  end: number,
  read: (offset: number, limit: number) => Promise<Read<T>>,
  page: (data: T) => { rows: Array<R>; total: number },
): Promise<Read<{ first: T; rows: Array<R> }>> {
  const first = await read(0, Math.min(end, 200));
  if ('failure' in first) {
    return first;
  }
  const { rows, total } = page(first.data);
  const combined = [...rows];
  while (combined.length && combined.length < Math.min(total, end)) {
    const next = await read(combined.length, Math.min(end - combined.length, 200));
    if ('failure' in next) {
      return next;
    }
    const more = page(next.data).rows;
    if (!more.length) {
      break;
    }
    combined.push(...more);
  }
  return { data: { first: first.data, rows: combined } };
}

/** Only compare the heads: an origin's own pinned order can differ from the
 * current sort facts, and it may append newly discovered rows at its tail. */
export function mergeWindow<T>(sources: Array<Array<T>>, compare: (a: T, b: T) => number, { start, end }: { start: number; end: number }): Array<T> {
  const streams = sources.flatMap((rows) => (rows.length ? [{ rows, index: 0 }] : []));
  const result: Array<T> = [];
  for (let i = 0; streams.length && i < end; i++) {
    const next = streams.reduce((a, b) => (compare(a.rows[a.index], b.rows[b.index]) <= 0 ? a : b));
    if (i >= start) {
      result.push(next.rows[next.index]);
    }
    if (++next.index === next.rows.length) {
      streams.splice(streams.indexOf(next), 1);
    }
  }
  return result;
}
