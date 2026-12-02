/**
 * Write tool content extraction helpers.
 *
 * Mirrors `edit-diff.ts`: the `write` tool view needs the file body rendered
 * from the first delta, not escaped JSON. Two producers:
 *
 *   - Finalized path: `extractWriteContent(content.args)` pulls `args.content`
 *     out of the settled arguments object.
 *   - Streaming path: `createWriteContentStreamer()` consumes raw JSON deltas
 *     from `content.text` via `@streamparser/json` reading `$.content`, and
 *     exposes a live, growing `content` string.
 *
 * Byte-identity contract: after a full args JSON is fed in chunks, the
 * streamer's `content` equals `extractWriteContent(finalArgs)` exactly — the
 * streaming→finalized handoff is invisible. This is the same contract
 * `edit-diff.ts` established for the edit tool. The streaming implementation is
 * backed by `@streamparser/json`.
 */
import { createToolArgumentStream } from './tool-argument-stream.js';

export interface WriteArgs {
  path: string;
  content: string;
}

/**
 * Extract the file body from finalized `write` tool arguments.
 *
 * Returns `args.content` when it is a string; returns `''` when `args` is
 * absent, not an object, or has no string `content` field.
 */
export function extractWriteContent(args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args) && 'content' in args && typeof args.content === 'string') {
    return args.content;
  }
  return '';
}

export interface WriteContentStreamer {
  /** Push the next chunk of raw JSON text received from the wire. */
  write(jsonDelta: string): void;
  /**
   * Live, growing view of the extracted file body. Grows monotonically as
   * partial values arrive.
   */
  readonly content: string;
  /** Release parser resources. Safe to call multiple times. */
  dispose(): void;
}

export function createWriteContentStreamer(): WriteContentStreamer {
  let content = '';
  const stream = createToolArgumentStream(['$.content'], ({ value }) => {
    if (typeof value === 'string') {
      content = value;
    }
  });
  return {
    ...stream,
    get content() {
      return content;
    },
  };
}
