import { errorToolResult, jsonToolResult } from '../tool-result.js';
import type { JsonToolResult } from '../tool-result.js';
import { spillRows } from './spill.js';

export async function rowResult<T>(
  tool: string,
  field: string,
  rows: ReadonlyArray<T> | undefined,
  signal?: AbortSignal,
  metadata = {},
  previewFirst?: (row: T) => T,
): Promise<JsonToolResult> {
  if (!rows) {
    return errorToolResult('The requested information was unavailable.');
  }
  const view = await spillRows(tool, rows, signal);
  return jsonToolResult(
    { ...metadata, [field]: rows },
    {
      modelView: { ...metadata, [field]: view.rows, preview: rows.length && !view.rows.length ? previewFirst?.(rows[0]) : undefined, spill: view.spill, warning: view.warning },
      details: { totalRows: rows.length, inlineRows: view.rows.length, spill: view.spill && { file: view.spill.file, rows: view.spill.rows }, warning: view.warning },
    },
  );
}
