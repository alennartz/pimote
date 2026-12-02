import { JSONParser } from '@streamparser/json';

export function createToolArgumentStream(paths: Array<string>, onValue: JSONParser['onValue']) {
  let parser: JSONParser | null = new JSONParser({ paths, emitPartialTokens: true, emitPartialValues: true, keepStack: false });
  let pending = '';
  function dispose(): void {
    parser = null;
    pending = '';
  }
  parser.onValue = onValue;
  parser.onError = dispose;

  return {
    write(delta: string): void {
      if (!parser || !delta) {
        return;
      }
      const chunk = pending + delta;
      const last = chunk.charCodeAt(chunk.length - 1);
      // The parser UTF-8 encodes each chunk independently. Keep both halves
      // of a surrogate pair in the same chunk.
      if (last >= 0xd8_00 && last <= 0xdb_ff) {
        pending = chunk.slice(-1);
        parser.write(chunk.slice(0, -1));
      } else {
        pending = '';
        parser.write(chunk);
      }
    },
    dispose,
  };
}
