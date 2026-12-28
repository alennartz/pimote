import type { TranscriptEntry, TranscriptQuery, TranscriptWindow } from '../../shared/dist/index.js';

interface Item {
  position: number;
  ref: TranscriptEntry;
  role?: string;
}

interface Row {
  head: Item;
  items: Array<Item>;
}

interface Branch<R extends Row> {
  rows: Array<R>;
  items: Array<Item>;
}

function locate({ rows, items }: Branch<Row>, anchor: TranscriptQuery['anchor']) {
  if (anchor.kind === 'tail') {
    return { index: rows.length - 1 };
  }
  const target = items.find((item) => item.ref.id === anchor.entryId);
  if (anchor.entryId !== undefined && !target) {
    throw new Error('Transcript anchor is not on the requested branch');
  }
  const owner = target?.ref.ownerEntryId ?? target?.ref.id;
  let position = target ? rows.findIndex((row) => row.head.ref.id === owner) : rows.length;
  if (position < 0) {
    // A state-only anchor sits between visible rows.
    position = 0;
    for (const item of items) {
      if (item === target) {
        break;
      }
      if (item.ref.visible) {
        position++;
      }
    }
    if (anchor.kind === 'after') {
      return { index: position };
    }
    if (anchor.kind === 'around') {
      position = Math.min(position, rows.length - 1);
    }
  }
  if (anchor.kind === 'before' || anchor.kind === 'after') {
    return { index: position + (anchor.kind === 'before' ? -1 : 1) };
  }
  if (anchor.kind === 'previous') {
    position--;
    while (position >= 0 && rows[position].head.role !== anchor.role) {
      position--;
    }
  }
  return { index: position, anchorId: rows[position]?.head.ref.id };
}

export function transcriptWindow<R extends Row>(branch: Branch<R>, query: TranscriptQuery, project: (row: R, include: (id: string) => boolean) => void): TranscriptWindow {
  const { rows, items } = branch;
  const { index, anchorId } = locate(branch, query.anchor);
  const known = new Set(query.knownEntryIds);
  let first = items.length;
  let last = -1;
  let bytes = 0;
  let start = index;
  let end = index;
  for (let i = 0; i < query.count; i++) {
    const forward = query.anchor.kind === 'after' || (query.anchor.kind === 'around' && (start === 0 || (end < rows.length - 1 && i % 2 === 0)));
    const next = i === 0 ? index : forward ? end + 1 : start - 1;
    const row = rows[next];
    if (!row) {
      break;
    }
    // Charge each parent link once, including bridges to a result beyond a visible notice.
    const rowStart = row.items[0].position;
    const rowEnd = row.items.at(-1)?.position ?? rowStart;
    const left = i === 0 ? rowStart : Math.min(rowStart, first);
    const right = i === 0 ? rowEnd : Math.max(rowEnd, last);
    for (let p = left; p < first && p <= right; p++) {
      bytes += Buffer.byteLength(JSON.stringify(items[p].ref)) + 1;
    }
    if (i > 0) {
      for (let p = last + 1; p <= right; p++) {
        bytes += Buffer.byteLength(JSON.stringify(items[p].ref)) + 1;
      }
    }
    project(row, (id) => !known.has(id));
    for (const { ref } of row.items) {
      if (ref.message) {
        bytes += Buffer.byteLength(JSON.stringify(ref.message)) + 11;
      }
    }
    if (i > 0 && bytes > (query.maxBytes ?? 256 * 1024)) {
      for (const item of row.items) {
        delete item.ref.message;
      }
      break;
    }
    start = Math.min(start, next);
    end = Math.max(end, next);
    first = left;
    last = right;
  }
  // Results may follow an interleaved notice. Preserve the complete parent chain even if the notice body is on the next page.
  const entries = (rows.length ? items.slice(first, last + 1) : items).map((item) => item.ref);
  return { entries, hasOlder: start > 0, hasNewer: end < rows.length - 1, anchorId, firstId: rows[start]?.head.ref.id, lastId: rows[end]?.head.ref.id };
}
