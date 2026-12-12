import { readdir, readlink, readFile, realpath } from 'node:fs/promises';
import { mapWithConcurrency } from './concurrency.js';

const PROC_SCAN_CONCURRENCY = 32;

function isErrnoException(value: unknown): value is NodeJS.ErrnoException {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  return 'code' in value && typeof value.code === 'string';
}

/**
 * Check if `pid` is a descendant (child, grandchild, etc.) of any PID in `ancestorPids`
 * by walking the ppid chain via /proc/<pid>/stat.
 * A PID is not considered a descendant of itself.
 */
async function isDescendantOfAny(pid: number, ancestorPids: Set<number>): Promise<boolean> {
  let current = pid;
  // Walk up to 64 levels to avoid infinite loops on broken /proc data
  for (let i = 0; i < 64; i++) {
    let stat: string;
    try {
      stat = await readFile(`/proc/${current}/stat`, 'utf8');
    } catch {
      return false;
    }
    // /proc/<pid>/stat format: pid (comm) state ppid ...
    // comm can contain spaces and parens, so find the last ')' first
    const lastParen = stat.lastIndexOf(')');
    if (lastParen === -1) {
      return false;
    }
    const afterComm = stat.slice(lastParen + 2); // skip ') '
    const fields = afterComm.split(' ');
    // fields[0] = state, fields[1] = ppid
    const ppid = Number(fields[1]);
    if (!Number.isInteger(ppid) || ppid <= 0) {
      return false;
    }
    if (ancestorPids.has(ppid)) {
      return true;
    }
    // Reached init — not a descendant
    if (ppid === 1) {
      return false;
    }
    current = ppid;
  }
  return false;
}

/** One root external pi process with its resolved working directory. */
interface ExternalPiProcessInfo {
  pid: number;
  cwd: string;
}

/**
 * Scan /proc for external pi processes with their working directories.
 *
 * `rootsOnly` controls how sub-agents are treated:
 * - true: exclude descendants of the current process (pimote server) and of
 *   any other pi process — only "root" pi processes come back. Takeover's
 *   exact-directory conflict check keeps this rule.
 * - false: exclude only the current process — every pi process counts,
 *   including Pimote-owned children and sub-agents spawned by an external pi.
 *   The disband activity guard uses this rule: a process whose cwd sits inside
 *   the hub subtree must never be silently ignored.
 *
 * Throws when /proc itself cannot be read: the disband activity guard fails
 * closed rather than treating an unavailable enumeration as "no activity".
 */
async function scanExternalPiProcesses(rootsOnly: boolean): Promise<Array<ExternalPiProcessInfo>> {
  const myPid = process.pid;

  const entries = await readdir('/proc');

  const candidatePids: Array<number> = [];
  for (const entry of entries) {
    const pid = Number(entry);
    if (Number.isInteger(pid) && pid > 0 && pid !== myPid) {
      candidatePids.push(pid);
    }
  }

  // First pass: collect all external pi processes (excluding ourselves) with bounded parallelism.
  // Check cmdline before cwd/realpath so non-pi processes skip symlink resolution.
  const scanned = await mapWithConcurrency(candidatePids, PROC_SCAN_CONCURRENCY, async (pid): Promise<ExternalPiProcessInfo | null> => {
    try {
      const cmdlineRaw = await readFile(`/proc/${pid}/cmdline`, 'utf8');
      const cmdline = cmdlineRaw.replaceAll('\0', ' ').trim();
      if (!isPiProcess(cmdline)) {
        return null;
      }

      const cwd = await readlink(`/proc/${pid}/cwd`);
      let resolvedCwd: string;
      try {
        resolvedCwd = await realpath(`/proc/${pid}/cwd`);
      } catch {
        resolvedCwd = cwd;
      }

      return { pid, cwd: resolvedCwd };
    } catch (error: unknown) {
      // ENOENT (process exited), EACCES (no permission) — skip
      const code = isErrnoException(error) ? error.code : undefined;
      if (code === 'ENOENT' || code === 'EACCES') {
        return null;
      }
      // Other errors — skip too, but don't crash
      return null;
    }
  });

  const allProcesses = scanned.filter((processInfo): processInfo is ExternalPiProcessInfo => processInfo !== null);

  if (allProcesses.length === 0) {
    return [];
  }

  // Second pass: exact-directory takeover keeps the root-process exclusion;
  // the destructive subtree guard keeps every pi process, including
  // descendants owned by Pimote or another pi process.
  if (!rootsOnly) {
    return allProcesses;
  }

  const ancestorPids = new Set([myPid, ...allProcesses.map((processInfo) => processInfo.pid)]);
  const keepFlags = await mapWithConcurrency(allProcesses, PROC_SCAN_CONCURRENCY, async (processInfo) => !(await isDescendantOfAny(processInfo.pid, ancestorPids)));
  return allProcesses.filter((_, index) => keepFlags[index]);
}

/**
 * Find external pi processes whose working directory matches `workspacePath`.
 * Scans /proc to find processes running pi-coding-agent in the given workspace.
 * Same exclusions as the root-only scan (`rootsOnly: true`).
 */
export async function findExternalPiProcesses(workspacePath: string): Promise<Array<number>> {
  let resolvedWorkspace: string;
  try {
    resolvedWorkspace = await realpath(workspacePath);
  } catch {
    return [];
  }

  let processes: Array<ExternalPiProcessInfo>;
  try {
    processes = await scanExternalPiProcesses(true);
  } catch {
    return [];
  }

  return processes.filter((processInfo) => processInfo.cwd === resolvedWorkspace).map((processInfo) => processInfo.pid);
}

/**
 * Working directories of every external pi process outside this server,
 * deduplicated — sub-agents of external pi processes included, so the
 * disband activity guard's subtree checks cannot miss them. Throws when
 * /proc cannot be read so the guard fails closed (never an empty "all
 * clear").
 */
export async function listExternalPiWorkingDirectories(): Promise<Array<string>> {
  const processes = await scanExternalPiProcesses(false);
  return [...new Set(processes.map((processInfo) => processInfo.cwd))];
}

/**
 * Check if a cmdline string belongs to a pi-coding-agent process.
 */
function isPiProcess(cmdline: string): boolean {
  if (cmdline.includes('pi-coding-agent')) {
    return true;
  }
  // Check if any argv[0] ends with '/pi' or is exactly 'pi'
  const parts = cmdline.split(/\s+/);
  for (const part of parts) {
    if (part === 'pi' || part.endsWith('/pi')) {
      return true;
    }
  }
  return false;
}

/**
 * Kill external pi processes in the given workspace.
 * Sends SIGTERM, waits 1 second, then SIGKILL if needed.
 * Returns the number of processes killed.
 */
export async function killExternalPiProcesses(workspacePath: string, targetPids?: Array<number>): Promise<number> {
  let pids = await findExternalPiProcesses(workspacePath);
  if (targetPids && targetPids.length > 0) {
    pids = pids.filter((pid) => targetPids.includes(pid));
  }
  if (pids.length === 0) {
    return 0;
  }

  let killed = 0;

  // Send SIGTERM to all
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGTERM');
      killed++;
    } catch {
      // Process already gone
    }
  }

  if (killed === 0) {
    return 0;
  }

  // Wait 1 second for graceful shutdown
  await new Promise((resolve) => {
    setTimeout(resolve, 1000);
  });

  // Check survivors and SIGKILL
  for (const pid of pids) {
    try {
      process.kill(pid, 0); // Check if alive
      // Still alive — force kill
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already gone between check and kill
      }
    } catch {
      // Already dead — good
    }
  }

  return killed;
}
