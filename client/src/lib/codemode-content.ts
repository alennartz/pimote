/**
 * Codemode tool code extraction helpers.
 *
 * Mirrors `write-content.ts`: the `codemode` tool view needs the script source
 * rendered from the first delta, not escaped JSON. Two producers:
 *
 *   - Finalized path: `extractCodemodeCode(content.args)` pulls `args.code`
 *     out of the settled arguments object.
 *   - Streaming path: `createCodemodeCodeStreamer()` consumes raw JSON deltas
 *     from `content.text` via `@streamparser/json` reading `$.code`, and
 *     exposes a live, growing `code` string.
 *
 * Byte-identity contract: after a full args JSON is fed in chunks, the
 * streamer's `code` equals `extractCodemodeCode(finalArgs)` exactly — the
 * streaming→finalized handoff is invisible. Same contract as `write-content.ts`
 * established for the write tool. The streaming implementation is backed by
 * `@streamparser/json`.
 */
import { createToolArgumentStream } from './tool-argument-stream.js';

export interface CodemodeArgs {
  code: string;
}

/**
 * Extract the script source from finalized `codemode` tool arguments.
 *
 * Returns `args.code` when it is a string; returns `''` when `args` is
 * absent, not an object, or has no string `code` field.
 */
export function extractCodemodeCode(args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args) && 'code' in args && typeof args.code === 'string') {
    return args.code;
  }
  return '';
}

export interface CodemodeCodeStreamer {
  /** Push the next chunk of raw JSON text received from the wire. */
  write(jsonDelta: string): void;
  /**
   * Live, growing view of the extracted script source. Grows monotonically as
   * partial values arrive.
   */
  readonly code: string;
  /** Release parser resources. Safe to call multiple times. */
  dispose(): void;
}

export function createCodemodeCodeStreamer(): CodemodeCodeStreamer {
  let code = '';
  const stream = createToolArgumentStream(['$.code'], ({ value }) => {
    if (typeof value === 'string') {
      code = value;
    }
  });
  return {
    ...stream,
    get code() {
      return code;
    },
  };
}
