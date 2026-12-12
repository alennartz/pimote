import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { contentText } from '@earendil-works/pi-ai';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionFactory, FileEntry } from '@earendil-works/pi-coding-agent';
import { arr, obj, opt, str } from '@earendil-works/pi-schema';
import type { TaskRequest, TaskResult } from '../../shared/dist/index.js';
import { checkedBranch } from './session-change-history/transcript.js';
import { projectChatEntries } from './session-chat-posts.js';
import { toolObject } from './tool-parameters.js';
import { errorToolResult, jsonToolResult } from './tool-result.js';

export function createTaskExtension(workspaces: { getByPath(path: string): { id: string } | undefined; request(request: TaskRequest): Promise<TaskResult> }): ExtensionFactory {
  return (pi) => {
    pi.registerTool({
      name: 'pimote_task_ready',
      label: 'Mark task ready to archive',
      exposure: 'direct',
      promptSnippet: 'Mark the current task ready for the user to archive after the work lands.',
      description:
        'Mark this task ready for archive review, without removing files. Only mark finished work after all its PRs have merged and no follow-up remains. Supply the resulting commit for each merged checkout, especially after a squash merge.',
      parameters: toolObject({
        landed: opt(
          arr(
            obj({
              name: str({ description: 'Checkout basename in this task, or the primary repository name for the root.' }),
              commit: str({ description: 'Full SHA of the commit on the target branch.' }),
            }),
          ),
        ),
      }),
      execute: async (_id, params, _signal, _onUpdate, ctx) => {
        const task = workspaces.getByPath(ctx.cwd);
        if (!task) {
          return errorToolResult('Not in a task workspace');
        }
        const landed = Object.fromEntries((params.landed ?? []).map((item) => [item.name, item.commit]));
        try {
          await workspaces.request({ op: 'ready', id: task.id, landed });
          return jsonToolResult({ ready: true });
        } catch (error) {
          return errorToolResult(error instanceof Error ? error.message : String(error));
        }
      },
    });
  };
}

const MAX_SESSION_BYTES = 64 * 1024 * 1024;
const MAX_SESSION_LINES = 100_000;
const MAX_TRANSCRIPT_TEXT_BYTES = 8 * 1024 * 1024;

async function transcriptEntries(path: string): Promise<Array<FileEntry>> {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || !info.size) {
      throw new Error('Invalid session file');
    }
    if (info.size > MAX_SESSION_BYTES) {
      throw new Error('Session file is too large to read as a transcript');
    }
    const entries: Array<FileEntry> = [];
    const ids = new Set<string>();
    let lines = 0;
    for await (const line of file.readLines({ end: info.size - 1, autoClose: false })) {
      if (++lines > MAX_SESSION_LINES) {
        throw new Error('Session file is too large to read as a transcript');
      }
      if (!line.trim()) {
        continue;
      }
      // A skipped malformed line can silently select an abandoned leaf.
      const [entry] = parseSessionEntries(line);
      if (!entry?.type || !entry.id || typeof entry.id !== 'string' || ids.has(entry.id) || (entries.length && entry.type === 'session')) {
        throw new Error('Invalid session entry');
      }
      ids.add(entry.id);
      entries.push(entry);
    }
    return entries;
  } finally {
    await file.close();
  }
}

export async function readTaskTranscript(path: string, cwd: string, id: string): Promise<NonNullable<TaskResult['transcript']>> {
  const entries = await transcriptEntries(path);
  const header = entries[0];
  if (header?.type !== 'session' || header.id !== id || header.cwd !== cwd) {
    throw new Error('Session does not belong to this task');
  }
  const manager = SessionManager.inMemory(undefined, undefined, entries);
  const branch = checkedBranch(manager, manager.getLeafId());
  if (!branch) {
    throw new Error('Invalid session branch');
  }
  const transcript: NonNullable<TaskResult['transcript']> = [];
  let bytes = 0;
  for (const entry of projectChatEntries(branch, branch)) {
    if (entry.type !== 'message') {
      continue;
    }
    const m = entry.message;
    if (m.role !== 'user' && m.role !== 'assistant') {
      continue;
    }
    const text = contentText(m.content);
    if (text) {
      bytes += Buffer.byteLength(text);
      if (bytes > MAX_TRANSCRIPT_TEXT_BYTES) {
        throw new Error('Conversation is too large for a transcript');
      }
      transcript.push({ role: m.role, text });
    }
  }
  return transcript;
}
