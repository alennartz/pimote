import { describe, expect, it } from 'vitest';
import { createWriteContentStreamer, extractWriteContent } from './write-content.js';
import { createCodemodeCodeStreamer, extractCodemodeCode } from './codemode-content.js';

const adapters = [
  {
    name: 'createWriteContentStreamer',
    create() {
      const streamer = createWriteContentStreamer();
      return {
        write: (delta: string) => streamer.write(delta),
        dispose: () => streamer.dispose(),
        get text() {
          return streamer.content;
        },
      };
    },
    args: (content: string) => ({ path: '/x.ts', content }),
    extract: extractWriteContent,
    structural: '{"path":"/x.ts",',
    partial: '{"path":"/x.ts","content":"a',
  },
  {
    name: 'createCodemodeCodeStreamer',
    create() {
      const streamer = createCodemodeCodeStreamer();
      return {
        write: (delta: string) => streamer.write(delta),
        dispose: () => streamer.dispose(),
        get text() {
          return streamer.code;
        },
      };
    },
    args: (code: string) => ({ code }),
    extract: extractCodemodeCode,
    structural: '{"other":',
    partial: '{"code":"a',
  },
];

describe.each(adapters)('$name', ({ create, args, extract, structural, partial }) => {
  it('starts with empty text', () => {
    const s = create();
    expect(s.text).toBe('');
    s.dispose();
  });

  it('remains empty after writing only structural JSON with no target value', () => {
    const s = create();
    s.write(structural);
    expect(s.text).toBe('');
    s.dispose();
  });

  it('matches finalized extraction once fully fed in one chunk', () => {
    const finalized = args('line one\nline two\n');
    const s = create();
    s.write(JSON.stringify(finalized));
    expect(s.text).toBe(extract(finalized));
    s.dispose();
  });

  it('produces identical final text when fed one character at a time', () => {
    const finalized = args('alpha\nbeta\ngamma');
    const s = create();
    for (const ch of JSON.stringify(finalized)) {
      s.write(ch);
    }
    expect(s.text).toBe(extract(finalized));
    s.dispose();
  });

  it('preserves text verbatim including escaped characters', () => {
    const text = 'const s = "he said \\"hi\\"";\n\ttabbed';
    const s = create();
    s.write(JSON.stringify(args(text)));
    expect(s.text).toBe(text);
    s.dispose();
  });

  it('reveals text progressively as a partial string grows', () => {
    const text = 'abcdef';
    const s = create();
    const snapshots: Array<string> = [];
    for (const ch of JSON.stringify(args(text))) {
      s.write(ch);
      snapshots.push(s.text);
    }
    expect(snapshots.some((value) => value.length > 0 && value.length < text.length && text.startsWith(value))).toBe(true);
    s.dispose();
  });

  it('grows only monotonically as partials come in', () => {
    const s = create();
    let previous = '';
    for (const ch of JSON.stringify(args('one\ntwo\nthree'))) {
      s.write(ch);
      expect(s.text.startsWith(previous)).toBe(true);
      previous = s.text;
    }
    s.dispose();
  });

  it('swallows malformed JSON without throwing', () => {
    const s = create();
    expect(() => {
      s.write(partial);
      s.write('!!! not valid json !!!');
    }).not.toThrow();
    s.dispose();
  });

  it('dispose is idempotent and does not mutate text', () => {
    const s = create();
    s.write(JSON.stringify(args('final text')));
    const before = s.text;
    s.dispose();
    s.dispose();
    expect(s.text).toBe(before);
  });
});
