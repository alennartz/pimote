import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { findExternalPiProcesses, killExternalPiProcesses, listExternalPiWorkingDirectories } from './takeover.js';

let tempDir: string;
const spawnedProcesses: Array<ChildProcess> = [];

afterEach(async () => {
  // Clean up any spawned processes
  for (const proc of spawnedProcesses) {
    try {
      proc.kill('SIGKILL');
    } catch {
      // Already dead
    }
  }
  spawnedProcesses.length = 0;

  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true }).catch(() => {});
  }
});

function spawnSleepProcess(cwd: string): ChildProcess {
  const child = spawn('sleep', ['60'], { cwd, stdio: 'ignore', detached: true });
  child.unref();
  spawnedProcesses.push(child);
  return child;
}

describe('findExternalPiProcesses', () => {
  it('excludes non-pi processes even if cwd matches', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));

    // Spawn a sleep process in tempDir — not a pi process
    const child = spawnSleepProcess(tempDir);
    // Give it a moment to start
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    const pids = await findExternalPiProcesses(tempDir);

    // sleep is not a pi process, so it should NOT be in the results
    expect(pids).not.toContain(child.pid);
  });

  it('returns empty array for non-existent workspace', async () => {
    const pids = await findExternalPiProcesses('/tmp/this-workspace-does-not-exist-' + Date.now());
    expect(pids).toEqual([]);
  });

  it('excludes pi sub-processes of the current process (server sub-agents)', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));

    // A stub script named 'pi' makes isPiProcess match argv[0]. A symlink to
    // sleep breaks on uutils coreutils (Ubuntu 26+), which refuses to run
    // under a foreign argv[0].
    const { writeFile, chmod } = await import('node:fs/promises');
    const piStub = join(tempDir, 'pi');
    await writeFile(piStub, '#!/bin/sh\nsleep 60\n');
    await chmod(piStub, 0o755);

    const child = spawn(piStub, ['60'], { cwd: tempDir, stdio: 'ignore', detached: true });
    child.unref();
    spawnedProcesses.push(child);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    const pids = await findExternalPiProcesses(tempDir);

    // This is a child of process.pid (the server), so exact-directory
    // takeover still excludes it.
    expect(pids).not.toContain(child.pid);
    await expect(listExternalPiWorkingDirectories()).resolves.toContain(tempDir);
  });

  it('excludes pi sub-processes of another pi process (external pi sub-agents)', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));

    const { writeFile, chmod, readFile } = await import('node:fs/promises');
    // Stub script for the same reason as above: survives uutils coreutils.
    const piStub = join(tempDir, 'pi');
    await writeFile(piStub, '#!/bin/sh\nsleep 60\n');
    await chmod(piStub, 0o755);

    const pidFile = join(tempDir, 'pids');
    const childDir = join(tempDir, 'child');
    const { mkdir } = await import('node:fs/promises');
    await mkdir(childDir);

    // Double-fork script: the intermediate shell exits immediately, causing
    // the real processes to be reparented to init (pid 1). This ensures
    // they are NOT descendants of process.pid (the test runner / server).
    // The inner script spawns a parent "pi" that backgrounds a child "pi".
    const script = join(tempDir, 'run-pi-tree.sh');
    await writeFile(
      script,
      [
        '#!/bin/sh',
        // Inner layer: runs detached from the test process
        "sh -c '",
        `  (cd "${childDir}" && "${piStub}" 60) &`, // child pi (backgrounded)
        `  child_pid=$!`,
        `  parent_pid=$$`,
        `  echo "$parent_pid $child_pid" > "${pidFile}"`,
        `  exec "${piStub}" 60`, // parent execs into pi
        "' &",
        // Outer shell exits immediately — orphans the inner tree
        'exit 0',
      ].join('\n'),
    );
    await chmod(script, '755');

    const launcher = spawn(script, [], {
      cwd: tempDir,
      stdio: 'ignore',
      detached: true,
    });
    launcher.unref();
    // Launcher exits immediately, no need to track

    // Wait for the pid file to appear and the processes to stabilize
    let parentPid = 0,
      childPid = 0;
    for (let i = 0; i < 20; i++) {
      await new Promise((resolve) => {
        setTimeout(resolve, 100);
      });
      try {
        const content = (await readFile(pidFile, 'utf8')).trim();
        const [p, c] = content.split(' ').map(Number);
        if (p > 0 && c > 0) {
          parentPid = p;
          childPid = c;
          break;
        }
      } catch {
        // pid file not yet written
      }
    }

    expect(parentPid).toBeGreaterThan(0);
    expect(childPid).toBeGreaterThan(0);

    // Track for cleanup
    const cleanup = (pid: number) =>
      ({
        kill: (sig: string) => {
          try {
            process.kill(pid, sig);
          } catch {
            /* expected */
          }
        },
      }) as any;
    spawnedProcesses.push(cleanup(parentPid), cleanup(childPid));

    const pids = await findExternalPiProcesses(tempDir);

    // The parent pi is a root external pi process — it should be detected.
    // The child pi is a sub-process of that parent pi — exact-directory
    // takeover keeps excluding it.
    expect(pids).not.toContain(childPid);
    expect(pids).toContain(parentPid);
    expect(pids.length).toBe(1);

    // The subtree guard uses the broader enumeration: it includes the child
    // process too, so a sub-agent cannot disappear under disband.
    await expect(listExternalPiWorkingDirectories()).resolves.toContain(childDir);
  });

  it('returns empty array when no processes match', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));
    const pids = await findExternalPiProcesses(tempDir);
    expect(pids).toEqual([]);
  });

  it('handles concurrent disappearing PIDs gracefully', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));

    // Spawn and immediately kill a process — simulates a PID that vanishes mid-scan
    const child = spawnSleepProcess(tempDir);
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
    child.kill('SIGKILL');
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });

    // Should not throw
    const pids = await findExternalPiProcesses(tempDir);
    expect(Array.isArray(pids)).toBe(true);
  });
});

describe('killExternalPiProcesses', () => {
  it('returns 0 when no pi processes found', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));
    const killed = await killExternalPiProcesses(tempDir);
    expect(killed).toBe(0);
  });

  it('returns 0 for non-existent workspace', async () => {
    const killed = await killExternalPiProcesses('/tmp/no-such-dir-' + Date.now());
    expect(killed).toBe(0);
  });

  it('does not kill non-pi processes', async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'pimote-takeover-test-'));

    const child = spawnSleepProcess(tempDir);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });

    const killed = await killExternalPiProcesses(tempDir);
    expect(killed).toBe(0);

    // Verify the sleep process is still alive
    let alive = false;
    try {
      process.kill(child.pid!, 0);
      alive = true;
    } catch {
      // process not alive
    }
    expect(alive).toBe(true);
  });
});
