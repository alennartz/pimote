export type PatchLine = Readonly<{
  kind: 'context' | 'addition' | 'deletion';
  text: string;
  beforeLine: number | null;
  afterLine: number | null;
  noNewline: boolean;
}>;

export type PatchRow = Readonly<{ before: PatchLine | null; after: PatchLine | null }>;

export function patchLineLabel(lines: ReadonlyArray<PatchLine>): string {
  function range(side: 'beforeLine' | 'afterLine'): string {
    const first = lines.find((line) => line[side] !== null)?.[side];
    const last = lines.findLast((line) => line[side] !== null)?.[side];
    if (first === undefined || first === null) {
      return '';
    }
    return first === last ? `L${first}` : `L${first}–${last}`;
  }
  const current = range('afterLine');
  if (!lines.some((line) => line.kind === 'deletion')) {
    return current;
  }
  const removed = `Old ${range('beforeLine')}`;
  return current ? `${removed} → ${current}` : removed;
}

export type ParsedPatchHunk = Readonly<{
  header: string;
  lines: ReadonlyArray<PatchLine>;
}>;

export type PatchHunk = Readonly<{
  header: string;
  lines: ReadonlyArray<PatchLine>;
  rows: ReadonlyArray<PatchRow>;
}>;

export type ParsedPatch = Readonly<{
  hunks: ReadonlyArray<ParsedPatchHunk>;
  modes: ReadonlyArray<string>;
}>;

const MODE_LINE = /^(?:old mode|new mode|new file mode|deleted file mode) [0-7]{6}$/;
const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;

export function alignLines(lines: ReadonlyArray<PatchLine>): ReadonlyArray<PatchRow> {
  const rows: Array<PatchRow> = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.kind === 'context') {
      rows.push({ before: line, after: line });
      index += 1;
      continue;
    }
    const before: Array<PatchLine> = [];
    const after: Array<PatchLine> = [];
    while (index < lines.length && lines[index].kind !== 'context') {
      const change = lines[index];
      (change.kind === 'deletion' ? before : after).push(change);
      index += 1;
    }
    for (let offset = 0; offset < Math.max(before.length, after.length); offset += 1) {
      rows.push({ before: before[offset] ?? null, after: after[offset] ?? null });
    }
  }
  return rows;
}

/** Parse hunk lines and file-mode metadata in a single pass without eagerly computing split rows. */
export function parsePatchDocument(text: string): ParsedPatch {
  const hunks: Array<{ header: string; lines: Array<PatchLine> }> = [];
  const modes: Array<string> = [];
  let hunk: (typeof hunks)[number] | undefined;
  let beforeLine = 0;
  let afterLine = 0;
  let beforeRemaining = 0;
  let afterRemaining = 0;

  for (const line of text.split(/\r?\n/)) {
    const header = HUNK_HEADER.exec(line);
    if (header) {
      beforeLine = Number(header[1]);
      afterLine = Number(header[3]);
      beforeRemaining = header[2] === undefined ? 1 : Number(header[2]);
      afterRemaining = header[4] === undefined ? 1 : Number(header[4]);
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
      continue;
    }
    if (!hunk) {
      if (MODE_LINE.test(line)) {
        modes.push(line);
      }
      continue;
    }
    if (line === String.raw`\ No newline at end of file`) {
      const previous = hunk.lines.at(-1);
      if (previous) {
        hunk.lines[hunk.lines.length - 1] = { ...previous, noNewline: true };
      }
      continue;
    }
    if (line.startsWith(' ') && beforeRemaining > 0 && afterRemaining > 0) {
      hunk.lines.push({ kind: 'context', text: line.slice(1), beforeLine, afterLine, noNewline: false });
      beforeLine += 1;
      afterLine += 1;
      beforeRemaining -= 1;
      afterRemaining -= 1;
    } else if (line.startsWith('-') && beforeRemaining > 0) {
      hunk.lines.push({ kind: 'deletion', text: line.slice(1), beforeLine, afterLine: null, noNewline: false });
      beforeLine += 1;
      beforeRemaining -= 1;
    } else if (line.startsWith('+') && afterRemaining > 0) {
      hunk.lines.push({ kind: 'addition', text: line.slice(1), beforeLine: null, afterLine, noNewline: false });
      afterLine += 1;
      afterRemaining -= 1;
    } else {
      hunk = undefined;
      if (MODE_LINE.test(line)) {
        modes.push(line);
      }
    }
  }
  return { hunks, modes };
}

export function parsePatchModes(text: string): ReadonlyArray<string> {
  return parsePatchDocument(text).modes;
}

export function parsePatch(text: string): ReadonlyArray<PatchHunk> {
  return parsePatchDocument(text).hunks.map(({ header, lines }) => ({ header, lines, rows: alignLines(lines) }));
}
