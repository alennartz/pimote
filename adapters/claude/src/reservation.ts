import { randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

function pathFor(directory: string, id: string): string {
  if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(id)) {
    throw new Error('Invalid Claude session ID');
  }
  return join(directory, id);
}

function syncDirectory(directory: string): void {
  const fd = openSync(directory, 'r');
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Claude creates no transcript until the first prompt. Only an unconsumed
// reservation may use sessionId; a lost transcript must never become a new chat.
export function reserveConversation(stateDirectory: string, binding: string, externalId?: string) {
  const directory = join(stateDirectory, '.pimote-sessions');
  const id = externalId ?? randomUUID();
  const path = pathFor(directory, id);
  const empty = `${path}.empty`;
  function bind(file: string): void {
    writeFileSync(file, binding, { flag: 'wx', mode: 0o600, flush: true });
    syncDirectory(directory);
  }
  if (externalId === undefined) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    bind(empty);
  }
  const isEmpty = existsSync(empty);
  if (readFileSync(isEmpty ? empty : path, 'utf8') !== binding) {
    throw new Error('Claude conversation belongs to another workspace or configuration');
  }
  return {
    id,
    empty: isEmpty,
    start() {
      if (this.empty) {
        // The atomic rename lets only one opener claim the first prompt.
        renameSync(empty, path);
        syncDirectory(directory);
        this.empty = false;
      }
    },
    bindFork(forkId: string) {
      const fork = pathFor(directory, forkId);
      if (fork === path || existsSync(`${fork}.empty`)) {
        throw new Error('Claude fork already exists');
      }
      bind(fork);
    },
  };
}

export function releaseConversation(stateDirectory: string, externalId: string): void {
  const directory = join(stateDirectory, '.pimote-sessions');
  const path = pathFor(directory, externalId);
  rmSync(path, { force: true });
  rmSync(`${path}.empty`, { force: true });
}
