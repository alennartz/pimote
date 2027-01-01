import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { ConversationRecords, resolveConversationAcrossWorkspaces } from './conversation-records.js';
import { ConversationSummaryIndex, sessionDirFor } from './conversation-summaries.js';

let tempDir: string;

beforeEach(async () => {
  tempDir = await mkdtemp(join(tmpdir(), 'pimote-test-'));
});

afterEach(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

/** One session file in the workspace's session directory. */
async function writeConversation(workspaceDir: string, agentDir: string, file: string, lines: Array<string>): Promise<string> {
  const sessionDir = sessionDirFor(workspaceDir, agentDir);
  await mkdir(sessionDir, { recursive: true });
  const sessionPath = join(sessionDir, file);
  await writeFile(sessionPath, lines.join('\n') + '\n', 'utf8');
  return sessionPath;
}

function conversationRecordsFor(agentDir: string): ConversationRecords {
  return new ConversationRecords(new ConversationSummaryIndex(agentDir));
}

describe('ConversationRecords.listConversationRecords()', () => {
  it('returns raw conversation summaries served by the summary cache', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionPath = await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [
      `{"type":"session","id":"abc-123","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`,
      `{"type":"message","timestamp":"2025-06-15T10:31:00.000Z","message":{"role":"user","content":"Hello world"}}`,
    ]);

    const summaries = new ConversationSummaryIndex(agentDir);
    const listSpy = vi.spyOn(summaries, 'list');
    const records = new ConversationRecords(summaries);

    const result = await records.listConversationRecords(workspaceDir);

    expect(listSpy).toHaveBeenCalledWith(workspaceDir, { failOnError: undefined });
    expect(result).toEqual([
      {
        path: sessionPath,
        id: 'abc-123',
        cwd: workspaceDir,
        name: undefined,
        parentSessionPath: undefined,
        created: new Date('2025-06-15T10:30:00.000Z'),
        modified: new Date('2025-06-15T10:31:00.000Z'),
        messageCount: 1,
        firstMessage: 'Hello world',
      },
    ]);
  });

  it('degrades to an empty result with a warning when enumeration fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const agentDir = join(tempDir, 'agent');
      const workspaceDir = join(tempDir, 'project');
      // A file where the session directory should be: readdir fails with
      // something other than ENOENT, so enumeration cannot prove its result.
      const sessionDir = sessionDirFor(workspaceDir, agentDir);
      await mkdir(sessionDir, { recursive: true });
      await rm(sessionDir, { recursive: true, force: true });
      await writeFile(sessionDir, 'not a directory', 'utf8');

      const records = conversationRecordsFor(agentDir);
      await expect(records.listConversationRecords(workspaceDir)).resolves.toEqual([]);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('throws on enumeration failure in strict mode', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionDir = sessionDirFor(workspaceDir, agentDir);
    await mkdir(sessionDir, { recursive: true });
    await rm(sessionDir, { recursive: true, force: true });
    await writeFile(sessionDir, 'not a directory', 'utf8');

    const records = conversationRecordsFor(agentDir);
    await expect(records.listConversationRecords(workspaceDir, { failOnError: true })).rejects.toThrow();
  });
});

describe('ConversationRecords.resolveConversationPath()', () => {
  it('resolves a conversation ID to its file path', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionPath = await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [
      `{"type":"session","id":"abc-123","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`,
    ]);

    const records = conversationRecordsFor(agentDir);
    await expect(records.resolveConversationPath(workspaceDir, 'abc-123')).resolves.toBe(sessionPath);
  });

  it('returns undefined for a missing conversation', async () => {
    const records = conversationRecordsFor(join(tempDir, 'agent'));
    await expect(records.resolveConversationPath(join(tempDir, 'nonexistent'), 'ghost')).resolves.toBeUndefined();
  });
});

describe('ConversationRecords.renameConversation()', () => {
  it('appends a Pi-compatible session_info entry without invoking SessionManager.open on v2/v3 files', async () => {
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionPath = await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [
      `{"type":"session","version":3,"id":"session-1","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`,
      `{"type":"message","id":"m1","parentId":null,"timestamp":"2025-06-15T10:31:00.000Z","message":{"role":"user","content":"Hello"}}`,
    ]);

    const openSpy = vi.spyOn(SessionManager, 'open');
    const records = conversationRecordsFor(agentDir);

    const renamed = await records.renameConversation(workspaceDir, 'session-1', 'Renamed Conversation');

    expect(renamed).toBe(true);
    expect(openSpy).not.toHaveBeenCalled();
    openSpy.mockRestore();

    // Verify both our summary index and Pi's SessionManager read the new name and parentId linkage.
    const listed = await records.listConversationRecords(workspaceDir);
    expect(listed[0]?.name).toBe('Renamed Conversation');
    const reopened = SessionManager.open(sessionPath);
    expect(reopened.getSessionName()).toBe('Renamed Conversation');
    expect(reopened.getLeafEntry()?.parentId).toBe('m1');
  });

  it('returns false when the session file cannot be found', async () => {
    const { SessionManager } = await import('@earendil-works/pi-coding-agent');

    const openSpy = vi.spyOn(SessionManager, 'open');
    const records = conversationRecordsFor(join(tempDir, 'agent'));
    vi.spyOn(records, 'resolveConversationPath').mockResolvedValue(undefined);

    const renamed = await records.renameConversation('/home/user/project', 'missing', 'Renamed Conversation');

    expect(renamed).toBe(false);
    expect(openSpy).not.toHaveBeenCalled();

    openSpy.mockRestore();
  });

  it('returns false when the session file vanishes mid-operation: pi silently writes nothing', async () => {
    // Pi's open() falls back to a new in-memory session whose appendSessionInfo
    // never flushes without a message — the rename must not report success.
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionPath = await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [
      `{"type":"session","id":"abc-123","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`,
    ]);

    const summaries = new ConversationSummaryIndex(agentDir);
    const records = new ConversationRecords(summaries);
    const list = summaries.list.bind(summaries);
    vi.spyOn(summaries, 'list').mockImplementation(async (...args) => {
      const result = await list(...args);
      await rm(sessionPath, { force: true }); // concurrent delete lands right after resolution
      return result;
    });

    await expect(records.renameConversation(workspaceDir, 'abc-123', 'Renamed Conversation')).resolves.toBe(false);
  });
});

describe('ConversationRecords.deleteConversation()', () => {
  it('deletes the session file when found', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [`{"type":"session","id":"abc-123","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`]);

    const records = conversationRecordsFor(agentDir);
    await expect(records.deleteConversation(workspaceDir, 'abc-123')).resolves.toBe(true);
    await expect(records.resolveConversationPath(workspaceDir, 'abc-123')).resolves.toBeUndefined();
  });

  it('returns false when the conversation cannot be found', async () => {
    const records = conversationRecordsFor(join(tempDir, 'agent'));
    await expect(records.deleteConversation(join(tempDir, 'nonexistent'), 'ghost')).resolves.toBe(false);
  });

  it('is idempotent when the file vanishes between resolution and delete', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceDir = join(tempDir, 'project');
    const sessionPath = await writeConversation(workspaceDir, agentDir, 's-1.jsonl', [
      `{"type":"session","id":"abc-123","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceDir}"}`,
    ]);

    const summaries = new ConversationSummaryIndex(agentDir);
    const records = new ConversationRecords(summaries);
    const list = summaries.list.bind(summaries);
    vi.spyOn(summaries, 'list').mockImplementation(async (...args) => {
      const result = await list(...args);
      await rm(sessionPath, { force: true }); // concurrent delete lands right after resolution
      return result;
    });

    await expect(records.deleteConversation(workspaceDir, 'abc-123')).resolves.toBe(true);
  });
});

describe('resolveConversationAcrossWorkspaces()', () => {
  it('keeps histories separate when a task and another workspace share a Pi directory encoding', async () => {
    const agentDir = join(tempDir, 'agent');
    const task = join(tempDir, 'task', 'project');
    const other = join(tempDir, 'task-project');
    const managerRoot = join(tempDir, 'manager');
    const records = new ConversationRecords(new ConversationSummaryIndex(agentDir, (path) => path === task));
    const file = await writeConversation(task, agentDir, 'task.jsonl', [JSON.stringify({ type: 'session', id: 'task-id', cwd: task })]);
    await writeConversation(other, agentDir, 'other.jsonl', [JSON.stringify({ type: 'session', id: 'other-id', cwd: other })]);
    expect((await records.listConversationRecords(task)).map((session) => session.id)).toEqual(['task-id']);
    expect(await records.deleteConversation(other, 'task-id')).toBe(false);
    await expect(resolveConversationAcrossWorkspaces(records, [other], managerRoot, 'task-id')).resolves.toBeUndefined();
    await expect(resolveConversationAcrossWorkspaces(records, [other, task], managerRoot, 'task-id')).resolves.toEqual({ workspacePath: task, sessionFilePath: file });
  });

  it('rejects misfiled task histories in both directions, including stale ID lookups, while keeping legacy moved conversations', async () => {
    const agentDir = join(tempDir, 'agent');
    const task = join(tempDir, 'task');
    const other = join(tempDir, 'other');
    const managerRoot = join(tempDir, 'manager');
    const records = new ConversationRecords(new ConversationSummaryIndex(agentDir, (path) => path === task));
    const header = (id: string, cwd: string) => [JSON.stringify({ type: 'session', id, cwd })];
    await writeConversation(other, agentDir, 'moved.jsonl', header('legacy', join(tempDir, 'old-repo')));
    await writeConversation(other, agentDir, 'task.jsonl', header('misfiled', task));
    await writeConversation(task, agentDir, 'saved.jsonl', header('saved', task));
    expect((await records.listConversationRecords(other)).map((session) => session.id)).toEqual(['legacy']);
    const find = () => resolveConversationAcrossWorkspaces(records, [other, task], managerRoot, 'saved');
    expect((await find())?.workspacePath).toBe(task);
    await writeConversation(task, agentDir, 'saved.jsonl', header('saved', other));
    expect(await find()).toBeUndefined();
    expect(await records.renameConversation(task, 'saved', 'New name')).toBe(false);
  });

  it('resolves across workspaces in parallel and serves subsequent lookups from the reverse cache', async () => {
    const agentDir = join(tempDir, 'agent');
    const workspaceA = join(tempDir, 'project-a');
    const workspaceB = join(tempDir, 'project-b');
    const managerRoot = join(tempDir, 'manager');
    const expectedPath = await writeConversation(workspaceB, agentDir, 's-b.jsonl', [
      `{"type":"session","id":"sess-b","timestamp":"2025-06-15T10:30:00.000Z","cwd":"${workspaceB}"}`,
    ]);

    const records = conversationRecordsFor(agentDir);
    const first = await resolveConversationAcrossWorkspaces(records, [workspaceA, workspaceB], managerRoot, 'sess-b');
    expect(first).toEqual({ workspacePath: workspaceB, sessionFilePath: expectedPath });

    const resolveSpy = vi.spyOn(records, 'resolveConversationPath');
    const second = await resolveConversationAcrossWorkspaces(records, [workspaceA, workspaceB], managerRoot, 'sess-b');
    expect(second).toEqual({ workspacePath: workspaceB, sessionFilePath: expectedPath });
    expect(resolveSpy).not.toHaveBeenCalled();
  });
});
