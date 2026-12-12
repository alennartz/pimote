import { describe, expect, it } from 'vitest';
import { TextExtractor } from './text-extractor.js';

describe('TextExtractor', () => {
  it('extracts plain text across chunk boundaries', () => {
    const extractor = new TextExtractor();
    extractor.write('{"te');
    expect(extractor.currentText()).toBe('');
    extractor.write('xt": "Hello ');
    expect(extractor.currentText()).toBe('Hello ');
    expect(extractor.isClosed()).toBe(false);
    extractor.write('world!"}');
    expect(extractor.currentText()).toBe('Hello world!');
    expect(extractor.isClosed()).toBe(true);
    expect(extractor.isErrored()).toBe(false);
  });

  it('decodes simple escapes and unicode escapes between plain spans', () => {
    const extractor = new TextExtractor();
    extractor.write(String.raw`{"text":"line1\n\t\"quoted\"\\\u0041\u00e9end"}`);
    expect(extractor.currentText()).toBe('line1\n\t"quoted"\\Aéend');
    expect(extractor.isClosed()).toBe(true);
    expect(extractor.isErrored()).toBe(false);
  });

  it('handles chunk boundaries splitting simple and unicode escape sequences', () => {
    const extractor = new TextExtractor();
    extractor.write('{"text":"hi\\');
    expect(extractor.currentText()).toBe('hi');
    extractor.write(String.raw`nthere\u00`);
    expect(extractor.currentText()).toBe('hi\nthere');
    extractor.write('42!"}');
    expect(extractor.currentText()).toBe('hi\nthereB!');
    expect(extractor.isClosed()).toBe(true);
  });

  it('marks errored on invalid escapes while retaining prior decoded text', () => {
    const extractor = new TextExtractor();
    extractor.write(String.raw`{"text":"prefix\xbad"}`);
    expect(extractor.currentText()).toBe('prefix');
    expect(extractor.isErrored()).toBe(true);
    expect(extractor.isClosed()).toBe(false);
    // Subsequent writes are ignored once errored.
    extractor.write('more');
    expect(extractor.currentText()).toBe('prefix');
  });

  it('marks errored on malformed unicode hex digits', () => {
    const extractor = new TextExtractor();
    extractor.write(String.raw`{"text":"ok\u12zz"}`);
    expect(extractor.currentText()).toBe('ok');
    expect(extractor.isErrored()).toBe(true);
  });

  it('handles empty strings and back-to-back escapes', () => {
    const empty = new TextExtractor();
    empty.write('{"text":""}');
    expect(empty.currentText()).toBe('');
    expect(empty.isClosed()).toBe(true);

    const consecutive = new TextExtractor();
    consecutive.write(String.raw`{"text":"\n\r\b\f\/"}`);
    expect(consecutive.currentText()).toBe('\n\r\b\f/');
    expect(consecutive.isClosed()).toBe(true);
  });
});
