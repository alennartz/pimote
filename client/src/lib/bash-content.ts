/**
 * Bash tool command extraction helpers.
 *
 * Tool-call arguments arrive as raw JSON while a call streams. Keep the
 * command source separate from that JSON so the tool view can render it as
 * highlighted bash, just like codemode renders its script source.
 */
import { createToolArgumentStream } from './tool-argument-stream.js';

export interface BashArgs {
  command: string;
}

/**
 * Extract the command source from finalized `bash` tool arguments.
 *
 * Returns `args.command` when it is a string, or `''` for any other shape.
 */
export function extractBashCommand(args: unknown): string {
  if (args !== null && typeof args === 'object' && !Array.isArray(args) && 'command' in args && typeof args.command === 'string') {
    return args.command;
  }
  return '';
}

export interface BashCommandStreamer {
  /** Push the next chunk of raw JSON text received from the wire. */
  write(jsonDelta: string): void;
  /** Live, growing view of the extracted command source. */
  readonly command: string;
  /** Release parser resources. Safe to call multiple times. */
  dispose(): void;
}

export function createBashCommandStreamer(): BashCommandStreamer {
  let command = '';
  const stream = createToolArgumentStream(['$.command'], ({ value }) => {
    if (typeof value === 'string') {
      command = value;
    }
  });
  return {
    ...stream,
    get command() {
      return command;
    },
  };
}
