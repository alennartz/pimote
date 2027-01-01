import { workerData } from 'node:worker_threads';
import { deleteSession, renameSession } from '@anthropic-ai/claude-agent-sdk';
import { releaseConversation } from './reservation.js';

type SessionOp = { op: 'delete'; cwd: string; externalId: string; stateDirectory: string } | { op: 'rename'; cwd: string; externalId: string; title: string };

function parseSessionOp(raw: unknown): SessionOp {
  if (!raw || typeof raw !== 'object' || !('op' in raw) || !('cwd' in raw) || !('externalId' in raw)) {
    throw new Error('Invalid Claude session operation payload.');
  }
  const { op, cwd, externalId } = raw;
  if (typeof cwd !== 'string' || typeof externalId !== 'string') {
    throw new Error('Invalid Claude session operation payload.');
  }
  if (op === 'delete' && 'stateDirectory' in raw && typeof raw.stateDirectory === 'string') {
    return { op, cwd, externalId, stateDirectory: raw.stateDirectory };
  }
  if (op === 'rename' && 'title' in raw && typeof raw.title === 'string') {
    return { op, cwd, externalId, title: raw.title };
  }
  throw new Error('Unsupported Claude session operation.');
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && /not found|ENOENT/i.test(error.message);
}

const data = parseSessionOp(workerData);

if (data.op === 'delete') {
  try {
    await deleteSession(data.externalId, { dir: data.cwd });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
  releaseConversation(data.stateDirectory, data.externalId);
} else {
  try {
    await renameSession(data.externalId, data.title, { dir: data.cwd });
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}
