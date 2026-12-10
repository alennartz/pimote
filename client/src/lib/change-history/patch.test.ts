import { describe, expect, it } from 'vitest';
import { parsePatch, parsePatchModes } from './patch.js';

const replacement = [
  'diff --git a/example.txt b/example.txt',
  'index abc123..def456 100644',
  '--- a/example.txt',
  '+++ b/example.txt',
  '@@ -10,4 +20,5 @@ function example()',
  ' keep',
  '-old a',
  '-old b',
  '+new a',
  '+new b',
  '+new c',
  ' tail',
  '@@ -40 +51 @@',
  '-last old',
  '+last new',
  '',
].join('\n');

describe('parsePatchModes', () => {
  it.each([
    ['old mode 100644\nnew mode 100755\n', ['old mode 100644', 'new mode 100755']],
    ['new file mode 100755\r\n', ['new file mode 100755']],
    ['deleted file mode 120000\n', ['deleted file mode 120000']],
  ])('preserves mode metadata from %s', (text, expected) => {
    expect(parsePatchModes(text)).toEqual(expected);
  });

  it('excludes paths, object IDs, and mode-like source lines', () => {
    const text = [
      'diff --git a/file b/file',
      'index abc..def 100644',
      '--- a/file',
      '+++ b/file',
      'old mode 100644',
      'new mode 100755',
      '@@ -1 +1 @@',
      '-old mode 100755',
      '+new file mode 100644',
      ' deleted file mode 100644',
    ].join('\n');
    expect(parsePatchModes(text)).toEqual(['old mode 100644', 'new mode 100755']);
  });
});

describe('parsePatch', () => {
  it('numbers each side from its hunk range and excludes file metadata', () => {
    const hunks = parsePatch(replacement);
    expect(hunks.map((hunk) => hunk.header)).toEqual(['@@ -10,4 +20,5 @@ function example()', '@@ -40 +51 @@']);
    expect(hunks[0].lines.map(({ text, beforeLine, afterLine }) => [text, beforeLine, afterLine])).toEqual([
      ['keep', 10, 20],
      ['old a', 11, null],
      ['old b', 12, null],
      ['new a', null, 21],
      ['new b', null, 22],
      ['new c', null, 23],
      ['tail', 13, 24],
    ]);
    expect(hunks[1].lines.map(({ beforeLine, afterLine }) => [beforeLine, afterLine])).toEqual([
      [40, null],
      [null, 51],
    ]);
  });

  it('aligns contiguous replacements and leaves the shorter side empty', () => {
    const [hunk] = parsePatch(replacement);
    expect(hunk.rows.map(({ before, after }) => [before?.text ?? null, after?.text ?? null])).toEqual([
      ['keep', 'keep'],
      ['old a', 'new a'],
      ['old b', 'new b'],
      [null, 'new c'],
      ['tail', 'tail'],
    ]);
    const [deletions] = parsePatch('@@ -1,2 +1 @@\n-one\n-two\n+replacement\n');
    expect(deletions.rows.map(({ before, after }) => [before?.text ?? null, after?.text ?? null])).toEqual([
      ['one', 'replacement'],
      ['two', null],
    ]);
  });

  it('handles added and deleted files without inventing line zero', () => {
    const [added] = parsePatch('--- /dev/null\n+++ b/new.txt\n@@ -0,0 +1,2 @@\n+first\n+\n');
    expect(added.lines.map(({ text, beforeLine, afterLine }) => [text, beforeLine, afterLine])).toEqual([
      ['first', null, 1],
      ['', null, 2],
    ]);
    expect(added.rows.every(({ before }) => before === null)).toBe(true);
    const [deleted] = parsePatch('@@ -1,2 +0,0 @@\n-first\n-\n');
    expect(deleted.lines.map(({ beforeLine, afterLine }) => [beforeLine, afterLine])).toEqual([
      [1, null],
      [2, null],
    ]);
    expect(deleted.rows.every(({ after }) => after === null)).toBe(true);
  });

  it('keeps no-newline notices on their source lines without advancing numbers', () => {
    const [hunk] = parsePatch('@@ -4,2 +8,2 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n tail\n');
    expect(hunk.rows[0].before?.noNewline).toBe(true);
    expect(hunk.rows[0].after?.noNewline).toBe(true);
    expect(hunk.rows[1].before?.beforeLine).toBe(5);
    expect(hunk.rows[1].after?.afterLine).toBe(9);
    expect(hunk.rows[1].before?.noNewline).toBe(false);
  });

  it('preserves header-like source text inside hunks but not trailing metadata', () => {
    const [hunk] = parsePatch('@@ -1 +1 @@\n--- source\n+++ source\ndiff --git a/next b/next\n--- a/next\n+++ b/next\n');
    expect(hunk.lines.map(({ text }) => text)).toEqual(['-- source', '++ source']);
  });

  it('keeps available preview lines from an incomplete hunk and accepts CRLF patches', () => {
    const [hunk] = parsePatch('@@ -12,3 +16,4 @@\r\n context\r\n-old\r\n+partial');
    expect(hunk.lines.map(({ text, beforeLine, afterLine }) => [text, beforeLine, afterLine])).toEqual([
      ['context', 12, 16],
      ['old', 13, null],
      ['partial', null, 17],
    ]);
  });

  it('does not present metadata-only patches as file source', () => {
    expect(parsePatch('diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n')).toEqual([]);
    expect(parsePatch('')).toEqual([]);
  });
});
