// Shared sandbox/server helpers for manual-test tools.
//
// Every tool boots a real `bin/pimote.js` in an isolated HOME (its own
// XDG dirs + PI_CODING_AGENT_DIR + PIMOTE_CONFIG_PATH) against fabricated
// workspace/session fixtures. Track and kill only the child PID a tool spawns;
// never use pattern-based pkill against shared binary paths.
//
// Exports:
//   freePort()                                        — one free TCP port
//   gitInit(dir, branch, { dirty, commit })           — fabricate a git repo
//   writeAgent(dir, name, description)                — Agent home
//   seedSession(sessionsRoot, workspaceDir, text, …)    — fabricated pi session
//     (options.at controls entry timestamps for recency fixtures)
//   startPimote({ port, sandboxHome, agentDir, configPath, logPath })
//   stopPimote(child)
//   waitForListening(child, port, logPath)

import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { spawn, execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { join, basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createNetServer } from 'node:net';
import { seedSessionDir } from './session-dir.mjs';

const execFile = promisify(execFileCb);

export const REPO_ROOT = fileURLToPath(new URL('../../../', import.meta.url));
export const PIMOTE_BIN = join(REPO_ROOT, 'bin', 'pimote.js');

export async function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

export async function gitInit(dir, branch, { dirty = false, commit = true, env } = {}) {
  await mkdir(dir, { recursive: true });
  const git = (...args) => execFile('git', ['-C', dir, ...args], { env });
  await git('init', '-b', branch);
  await writeFile(join(dir, 'README.md'), `# ${basename(dir)}\n`);
  if (commit) {
    await git('add', '.');
    await git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'init');
  }
  if (dirty) {
    await writeFile(join(dir, 'dirty.txt'), 'uncommitted\n');
  }
}

export async function writeAgent(dir, name, description) {
  await mkdir(join(dir, '.pimote'), { recursive: true });
  await writeFile(join(dir, '.pimote', 'agent.json'), JSON.stringify({ name, description }));
  await writeFile(join(dir, 'SOUL.md'), `You are ${name}, a fixture Agent.\n`);
}

/**
 * Fabricated pi session jsonl under the SDK-exact session-dir encoding.
 * Entries form a tree via parentId (the replay walks root → leaf).
 * `options.at` fixes entry timestamps so recency-ordering fixtures control
 * `ConversationSummary.modified` deterministically.
 */
export async function seedSession(sessionsRoot, workspaceDir, userText, assistantText, { at, idleMarker } = {}) {
  const sessionId = randomUUID();
  const sessionDir = seedSessionDir(sessionsRoot, workspaceDir);
  await mkdir(sessionDir, { recursive: true });
  const isoNow = (at ?? new Date()).toISOString();
  const ms = Date.parse(isoNow);
  const filename = `${isoNow.replaceAll(':', '-')}_${sessionId}.jsonl`;
  const lines = [
    { type: 'session', version: 3, id: sessionId, timestamp: isoNow, cwd: workspaceDir },
    {
      type: 'message',
      id: 'user-0001',
      parentId: null,
      timestamp: isoNow,
      message: { role: 'user', content: [{ type: 'text', text: userText }], timestamp: ms },
    },
    {
      type: 'message',
      id: 'asst-0001',
      parentId: 'user-0001',
      timestamp: isoNow,
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: assistantText }],
        api: 'openai-completions',
        provider: 'fabricated',
        model: 'fixture',
        usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 20, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop',
        timestamp: ms,
        responseId: `resp_${sessionId}`,
      },
    },
  ];
  if (idleMarker) {
    lines.push({ type: 'custom', id: 'idle-0001', parentId: lines.at(-1).id, timestamp: isoNow, customType: idleMarker, data: { at: isoNow } });
  }
  await writeFile(join(sessionDir, filename), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  return sessionId;
}

export function startPimote({ port, sandboxHome, agentDir, configPath, logPath }) {
  const env = {
    ...process.env,
    HOME: sandboxHome,
    XDG_CONFIG_HOME: join(sandboxHome, '.config'),
    XDG_STATE_HOME: join(sandboxHome, '.local', 'state'),
    XDG_DATA_HOME: join(sandboxHome, '.local', 'share'),
    XDG_CACHE_HOME: join(sandboxHome, '.cache'),
    PI_CODING_AGENT_DIR: agentDir,
    PIMOTE_CONFIG_PATH: configPath,
    NODE_ENV: 'production',
  };
  const child = spawn(process.execPath, [PIMOTE_BIN, '--loopback', '--port', String(port)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  const tee = (chunk) => {
    void appendFile(logPath, chunk).catch(() => {});
  };
  child.stdout.on('data', tee);
  child.stderr.on('data', tee);
  return child;
}

export async function stopPimote(child) {
  if (!child || child.exitCode !== null) {
    return;
  }
  child.kill('SIGTERM');
  await Promise.race([
    once(child, 'exit'),
    new Promise((resolve) => {
      setTimeout(resolve, 5000);
    }),
  ]);
  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
  await new Promise((resolve) => {
    setTimeout(resolve, 300);
  });
}

export async function waitForListening(child, port, logPath) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode) {
      throw new Error(`pimote exited early (${child.signalCode ?? child.exitCode}); see ${logPath}`);
    }
    try {
      const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) {
        return;
      }
    } catch {
      // Retry while the process completes boot.
    }
    await new Promise((resolve) => {
      setTimeout(resolve, 200);
    });
  }
  throw new Error(`pimote did not listen on :${port} within 30s; see ${logPath}`);
}
