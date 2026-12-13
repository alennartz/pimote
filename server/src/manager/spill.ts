import { truncateTail } from '@earendil-works/pi-coding-agent';
import { mkdir, readdir, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { PIMOTE_TOOL_SPILL_DIR } from '../paths.js';

/** Maximum UTF-8 bytes of complete JSONL rows in the model view. */
export const SPILL_INLINE_BYTES = 16 * 1024;

/** Spill files older than this are pruned (best-effort) on the next spill. */
const SPILL_TTL_MS = 24 * 60 * 60 * 1000;

/** Pointer to the complete result, embedded in the tool payload. */
export interface SpillInfo {
  /** Absolute path of the spill file; one JSON row per line, same order. */
  file: string;
  /** Rows in the spill file. */
  rows: number;
  /** UTF-8 bytes in the spill file. */
  bytes: number;
  /** Instruction for searching the file with CLI tools. */
  hint: string;
}

/** The list tool's rows after the guard: the inline prefix, plus spill
 *  metadata when the guard fired. */
export interface SpillOutcome<T> {
  rows: Array<T>;
  spill?: SpillInfo;
  warning?: string;
}

/** Keep a bounded prefix for the model and save the entire list on overflow. */
export async function spillRows<T>(tool: string, rows: ReadonlyArray<T>, signal?: AbortSignal): Promise<SpillOutcome<T>> {
  signal?.throwIfAborted();
  const serialized = rows.map((row) => JSON.stringify(row));
  let cut = 0;
  let used = 0;
  for (const line of serialized) {
    used += Buffer.byteLength(line) + 1;
    if (used > SPILL_INLINE_BYTES) {
      break;
    }
    cut++;
  }
  if (cut === rows.length) {
    return { rows: [...rows] };
  }

  const file = join(PIMOTE_TOOL_SPILL_DIR, `${tool}-${stamp()}.jsonl`);
  signal?.throwIfAborted();
  const contents = `${serialized.join('\n')}\n`;
  const bytes = Buffer.byteLength(contents);
  try {
    await mkdir(PIMOTE_TOOL_SPILL_DIR, { recursive: true, mode: 0o700 });
    await writeFile(file, contents, { mode: 0o600, signal });
  } catch (error) {
    await unlink(file).catch(() => {});
    signal?.throwIfAborted();
    const reason = truncateTail(error instanceof Error ? error.message : String(error), { maxLines: 3, maxBytes: 512 });
    return {
      rows: rows.slice(0, cut),
      warning: `Full output is unavailable because the spill file could not be saved: ${reason.content}${reason.truncated ? ' (error truncated)' : ''}. ${rows.length - cut} rows are omitted from this view.`,
    };
  }
  await pruneOldSpills();

  return {
    rows: rows.slice(0, cut),
    spill: {
      file,
      rows: rows.length,
      bytes,
      hint:
        `All ${rows.length} rows were saved to ${file} (${bytes} bytes, ${rows.length} lines). ` +
        `The file contains JSONL rows in result order. Search it with jq or grep, for example: ` +
        `jq -c 'select(.name // .id | test("PATTERN"; "i"))' ${file}.`,
    },
  };
}

/** Collision-safe file stamp: millisecond time plus a short random suffix. */
function stamp(): string {
  return `${new Date().toISOString().replaceAll(':', '-')}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Delete spill files past the TTL. Best-effort: a failure to prune must
 *  never fail the tool result the prune serves. */
async function pruneOldSpills(): Promise<void> {
  try {
    const cutoff = Date.now() - SPILL_TTL_MS;
    const files = await readdir(PIMOTE_TOOL_SPILL_DIR);
    await Promise.all(
      files
        .filter((name) => name.endsWith('.jsonl'))
        .map(async (name) => {
          const path = join(PIMOTE_TOOL_SPILL_DIR, name);
          const mtime = (await stat(path)).mtimeMs;
          if (mtime < cutoff) {
            await unlink(path).catch(() => {});
          }
        }),
    );
  } catch {
    // Pruning is opportunistic: races with concurrent prunes or an unreadable
    // state dir leave an extra file for the next spill to sweep.
  }
}
