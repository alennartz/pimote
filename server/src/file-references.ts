import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import type { AutocompleteResponseItem } from '../../shared/dist/index.js';
import { readHubMarker } from './hub-manifest.js';

/**
 * Candidate executable names for `fd`. Debian/Ubuntu ship the binary as
 * `fdfind` to avoid a name clash, so both are tried.
 */
const FD_BINARY_NAMES = ['fd', 'fdfind'];

/**
 * Common install directories to probe in addition to `PATH`. The server process
 * is often launched with a minimal `PATH` that omits these, so an `fd` installed
 * via cargo, Homebrew, or pi's own bin dir would otherwise be invisible.
 */
function fdSearchDirs(): Array<string> {
  const home = homedir();
  const pathDirs = (process.env.PATH ?? '').split(delimiter).filter((d) => d.length > 0);
  const extraDirs = [join(home, '.pi', 'agent', 'bin'), join(home, '.cargo', 'bin'), join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin', '/opt/homebrew/bin'];
  return [...pathDirs, ...extraDirs];
}

const FD_NULL_CACHE_TTL_MS = 10_000;
let cachedFdLookup: { pathEnv: string; result: string | null; expiresAt: number } | null = null;

function probeFdPath(dirs: Array<string>): string | null {
  for (const dir of dirs) {
    for (const name of FD_BINARY_NAMES) {
      const candidate = resolve(dir, name);
      try {
        accessSync(candidate, constants.X_OK);
        if (statSync(candidate).isFile()) {
          return candidate;
        }
      } catch {
        // Not here; keep probing.
      }
    }
  }
  return null;
}

/**
 * Resolve an `fd` executable to an absolute path, probing `PATH` and common
 * install dirs for both `fd` and `fdfind`. Returns `null` when none is found.
 * Memoizes default PATH lookups so autocomplete keystrokes never block the
 * event loop with synchronous `accessSync`/`statSync` probes.
 */
export function resolveFdPath(dirs?: Array<string>): string | null {
  if (dirs !== undefined) {
    return probeFdPath(dirs);
  }
  const pathEnv = process.env.PATH ?? '';
  const now = Date.now();
  if (cachedFdLookup && cachedFdLookup.pathEnv === pathEnv && (cachedFdLookup.result !== null || now < cachedFdLookup.expiresAt)) {
    return cachedFdLookup.result;
  }
  const result = probeFdPath(fdSearchDirs());
  cachedFdLookup = { pathEnv, result, expiresAt: result === null ? now + FD_NULL_CACHE_TTL_MS : Number.POSITIVE_INFINITY };
  return result;
}

/** Cap on the number of fd results requested. */
const MAX_RESULTS = 50;

/**
 * `fd`-backed `@`-file-path autocomplete. Mirrors pi's interactive TUI `@`
 * behavior (`CombinedAutocompleteProvider` / `walkDirectoryWithFd`): parse the
 * incoming `@`-token, shell out to `fd` to walk the conversation's working tree, and
 * map the results into the generic `AutocompleteResponseItem` shape the client
 * already renders.
 *
 * This module is autocomplete-only. It does NOT expand `@` references into
 * `<file>` blocks, attach images, or otherwise materialize file contents — the
 * agent reads referenced files with its own `read` tool. The literal `@path`
 * text flows through the existing prompt/steer/follow_up commands unchanged.
 */

/**
 * A single `fd` invocation, surfaced as a seam so the actual subprocess can be
 * substituted in tests. `args` is the full argument vector passed to the `fd`
 * binary (flags + `--base-directory` + the positional query pattern). `baseDir`
 * and `query` are the resolved search root and positional pattern, exposed for
 * convenience so callers/tests don't have to re-derive them from `args`.
 */
export interface FdInvocation {
  /** The resolved `fd` executable path. */
  fdPath: string;
  /** The resolved search root passed via `--base-directory`. */
  baseDir: string;
  /** The positional fuzzy/path query pattern passed to `fd` (`''` when none). */
  query: string;
  /** The full argument vector handed to the `fd` process (excludes the executable itself). */
  args: Array<string>;
}

/**
 * Result of running `fd`. `available` is `false` only when the `fd` binary is
 * missing (e.g. spawn `ENOENT`); any other failure degrades to `available:true`
 * with no `lines`. `lines` are `fd`'s stdout entries — paths relative to
 * `baseDir`, with directory entries carrying a trailing `/`.
 */
export interface FdRunResult {
  available: boolean;
  lines: Array<string>;
}

/** Runs one `fd` invocation. The default runner spawns the real `fd` binary. */
export type FdRunner = (invocation: FdInvocation) => Promise<FdRunResult>;

export interface CompleteFileRefsInput {
  /** The `@`-token as typed, e.g. `@`, `@src/`, `@"my dir/`. */
  prefix: string;
  /** Conversation working directory; bare/relative/`./`/`../` prefixes resolve against this. */
  cwd: string;
  /** Optional `fd` executable path; defaults to probing PATH and common install
   * dirs for `fd`/`fdfind` via {@link resolveFdPath}. */
  fdPath?: string;
  /** Optional `fd` runner seam; defaults to a real spawn-based runner. */
  runFd?: FdRunner;
}

export interface CompleteFileRefsResult {
  /**
   * Suggestions to render. `value` is the token to insert (leading `@`, quoting
   * when the path contains spaces or the prefix was quoted, trailing `/` for
   * directories); `label` is the display path. Empty when `fd` is unavailable.
   */
  items: Array<AutocompleteResponseItem>;
  /**
   * `false` when `fd` is missing — the caller should surface a one-time warning.
   * `true` whenever `fd` ran (even if it produced no matches).
   */
  fdAvailable: boolean;
}

/**
 * Compute `@`-file-path autocomplete suggestions for the given prefix, resolved
 * against `cwd`. Returns `{ items: [], fdAvailable: false }` when `fd` is
 * missing so the caller can emit a one-time warning.
 */
export async function completeFileRefs(input: CompleteFileRefsInput): Promise<CompleteFileRefsResult> {
  const { cwd, prefix } = input;
  const fdPath = input.fdPath ?? resolveFdPath() ?? 'fd';
  const runFd = input.runFd ?? defaultRunFd;

  const { quoted, scope, query } = parsePrefix(prefix);
  const baseDir = resolveBaseDir(scope, cwd);

  const args = [
    '--fixed-strings',
    '--print0',
    '--type',
    'f',
    '--type',
    'd',
    '--hidden',
    '--follow',
    '--exclude',
    '.git',
    '--max-results',
    String(MAX_RESULTS),
    '--base-directory',
    baseDir,
  ];
  // The hub ignores its own links. Search the local checkouts as explicit
  // roots so fd still applies each member's ignore rules and one global cap.
  const members = await hubSearchRoots(baseDir);
  if (members.length > 0) {
    args.push('--', query, '.', ...members);
  } else if (query !== '') {
    args.push('--', query);
  }

  const invocation: FdInvocation = { fdPath, baseDir, query, args };
  const { available, lines } = await runFd(invocation);

  if (!available) {
    return { items: [], fdAvailable: false };
  }

  // fd searches below explicit roots but doesn't return the roots themselves.
  const ignoreCase = query === query.toLowerCase();
  const directories = members.filter((name) => (ignoreCase ? name.toLowerCase() : name).includes(query)).map((name) => `${name}/`);
  const paths = [...new Set([...directories, ...lines])].slice(0, MAX_RESULTS);
  return { items: paths.map((line) => mapLineToItem(line, scope, quoted)), fdAvailable: true };
}

async function hubSearchRoots(baseDir: string): Promise<Array<string>> {
  const marker = await readHubMarker(baseDir);
  if (marker?.representation !== 'symlink') {
    return [];
  }
  const roots = await Promise.all(
    marker.members.map(async ({ name }) => {
      const entry = await stat(join(baseDir, name)).catch(() => undefined);
      return entry?.isDirectory() ? name : undefined;
    }),
  );
  return roots.filter((name) => name !== undefined);
}

/**
 * Parse the raw `@`-token into the quoting flag, the typed directory scope (the
 * text up to and including the last `/`), and the fd query pattern (the trailing
 * segment after the last `/`).
 */
function parsePrefix(prefix: string) {
  let rest = prefix.startsWith('@') ? prefix.slice(1) : prefix;
  let quoted = false;
  if (rest.startsWith('"')) {
    quoted = true;
    rest = rest.slice(1);
  }
  const lastSlash = rest.lastIndexOf('/');
  if (lastSlash === -1) {
    return { quoted, scope: '', query: rest };
  }
  return { quoted, scope: rest.slice(0, lastSlash + 1), query: rest.slice(lastSlash + 1) };
}

/** Resolve the typed scope string to an absolute search root against `cwd`. */
function resolveBaseDir(scope: string, cwd: string): string {
  return scope.startsWith('~/') ? resolve(homedir(), `.${scope.slice(1)}`) : resolve(cwd, scope);
}

/** Map one fd output line to an inserted-token autocomplete item. */
function mapLineToItem(line: string, scope: string, quoted: boolean): AutocompleteResponseItem {
  const path = scope + line;
  const needsQuote = quoted || /\s/.test(path);
  const value = needsQuote ? `@"${path}"` : `@${path}`;
  return { value, label: line };
}

/** Upper bound on one `fd` autocomplete invocation so huge directories cannot hang a request. */
const FD_TIMEOUT_MS = 5000;

/**
 * Default fd runner: spawns the real `fd` binary. On spawn `ENOENT` reports
 * `available: false`; on any other failure degrades to `available: true` with no
 * entries; on success reads NUL-delimited paths.
 */
const defaultRunFd: FdRunner = (invocation: FdInvocation): Promise<FdRunResult> =>
  new Promise((resolvePromise) => {
    execFile(invocation.fdPath, invocation.args, { timeout: FD_TIMEOUT_MS }, (error, stdout) => {
      if (error) {
        resolvePromise({ available: error.code !== 'ENOENT', lines: [] });
        return;
      }
      // In --print0 mode fd can prefix relative paths with "./".
      const lines = stdout
        .split('\0')
        .filter(Boolean)
        .map((path) => path.replace(/^\.\//, ''));
      resolvePromise({ available: true, lines });
    });
  });
