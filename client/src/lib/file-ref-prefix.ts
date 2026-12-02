/**
 * Client-side extraction of the `@`-file-path autocomplete token. Mirrors pi's
 * interactive TUI `CombinedAutocompleteProvider.extractAtPrefix`: given the text
 * before the cursor, return the `@`-token the user is currently typing, or
 * `null` when the cursor is not inside an `@`-token.
 *
 * The returned token includes the leading `@` (and the opening `"` for quoted
 * `@"…"` tokens that may contain spaces). It is sent verbatim as the
 * `complete_file_refs` command `prefix`. The `@` only triggers when it sits at a
 * token boundary — the start of the line or immediately after a path delimiter
 * (whitespace, quote, `=`) — so mid-word `@` (e.g. an email address) does not
 * trigger completion.
 */
export function extractFileRefPrefix(textBeforeCursor: string): string | null {
  let start = -1;
  for (let i = 0; i < textBeforeCursor.length; i++) {
    const char = textBeforeCursor[i];
    if (char === '@' && (i === 0 || /[\s"=]/.test(textBeforeCursor[i - 1]))) {
      start = i;
      if (textBeforeCursor[i + 1] === '"') {
        const end = textBeforeCursor.indexOf('"', i + 2);
        if (end === -1) {
          return textBeforeCursor.slice(start);
        }
        i = end;
        start = -1;
      }
    } else if (/\s/.test(char)) {
      start = -1;
    }
  }
  return start === -1 ? null : textBeforeCursor.slice(start);
}

/** Outcome of applying a selected `@`-file-ref autocomplete item to the input. */
export interface FileRefSelection {
  /** Text to insert in place of the current `@`-token. */
  insertedText: string;
  /** True when the selection is a directory — the menu stays open to drill in. */
  isDirectory: boolean;
  /** For a directory, the still-open token to re-arm as the next prefix; else null. */
  nextPrefix: string | null;
}

/**
 * Decide how a selected `@`-file-ref item is applied to the input.
 *
 * `value` is the server-produced inserted token: `@path`, `@path/`,
 * `@"quoted path"`, or `@"quoted dir/"`. Note the closing quote on a quoted
 * directory falls *after* the trailing slash (`@"my dir/"`), so directory
 * detection tests the path portion, not the raw value's last character.
 *
 * For a directory drill-in the inserted text is the *still-open* token (no
 * closing quote for quoted tokens) so continued typing extends the same
 * `@`-token; a terminal file keeps the closed form as-is.
 */
export function resolveFileRefSelection(value: string): FileRefSelection {
  const isQuoted = value.startsWith('@"') && value.endsWith('"');
  const path = isQuoted ? value.slice(2, -1) : value.slice(1);
  if (!path.endsWith('/')) {
    return { insertedText: value, isDirectory: false, nextPrefix: null };
  }
  const openToken = isQuoted ? `@"${path}` : `@${path}`;
  return { insertedText: openToken, isDirectory: true, nextPrefix: openToken };
}
