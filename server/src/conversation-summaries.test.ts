import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { appendFile, mkdir, mkdtemp, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { ConversationSummaryIndex, sessionDirFor } from './conversation-summaries.js';

let agentDir: string;
let workspacePath: string;
let index: ConversationSummaryIndex;

beforeEach(async () => {
  agentDir = await mkdtemp(join(tmpdir(), 'pimote-summaries-'));
  workspacePath = '/home/user/project-under-test';
  index = new ConversationSummaryIndex(agentDir);
});

afterEach(async () => {
  await rm(agentDir, { recursive: true, force: true });
});

/** Write a session file into the workspace's session directory under the test agent dir. */
async function writeConversation(fileName: string, lines: Array<string>, forWorkspace = workspacePath): Promise<string> {
  const dir = sessionDirFor(forWorkspace, agentDir);
  await mkdir(dir, { recursive: true });
  const filePath = join(dir, fileName);
  await writeFile(filePath, `${lines.join('\n')}\n`, 'utf8');
  return filePath;
}

function conversationLines(overrides: { id?: string; cwd?: string; extra?: Array<string> } = {}): Array<string> {
  return [
    `{"type":"session","id":"${overrides.id ?? 's-1'}","timestamp":"2025-06-15T10:00:00.000Z","cwd":"${overrides.cwd ?? workspacePath}"}`,
    '{"type":"message","timestamp":"2025-06-15T10:01:00.000Z","message":{"role":"user","content":"Hello world"}}',
    '{"type":"message","timestamp":"2025-06-15T10:02:00.000Z","message":{"role":"assistant","content":[{"type":"text","text":"Hi there"}]}}',
    ...(overrides.extra ?? []),
  ];
}

describe('sessionDirFor', () => {
  it('mirrors Pi session directory encoding: leading separator stripped, separators and colons dashed, wrapped in --', () => {
    expect(sessionDirFor('/home/user/proj', '/agent')).toBe('/agent/sessions/--home-user-proj--');
    expect(sessionDirFor('/home/user/proj/', '/agent')).toBe('/agent/sessions/--home-user-proj--');
    expect(sessionDirFor('/a/b c/d', '/agent')).toBe('/agent/sessions/--a-b c-d--');
    expect(sessionDirFor('/c:/x', '/agent')).toBe('/agent/sessions/--c--x--');
  });
});

describe('ConversationSummaryIndex.listMany()', () => {
  it('returns summaries keyed by workspace path across workspaces in one pass', async () => {
    const otherWorkspace = '/home/user/other-project';
    await writeConversation('s-1.jsonl', conversationLines());
    await writeConversation('s-2.jsonl', conversationLines({ id: 's-2' }), otherWorkspace);

    const result = await index.listMany([workspacePath, otherWorkspace]);

    expect(result.get(workspacePath)!.map((s) => s.id)).toEqual(['s-1']);
    expect(result.get(otherWorkspace)!.map((s) => s.id)).toEqual(['s-2']);
    expect(result.get(workspacePath)).toEqual(await index.list(workspacePath));
    expect(result.get(otherWorkspace)).toEqual(await index.list(otherWorkspace));
  });

  it('an empty batch returns an empty map', async () => {
    expect(await index.listMany([])).toEqual(new Map());
  });

  it('workspaces without a session directory contribute an empty list', async () => {
    const result = await index.listMany(['/home/user/no-such-workspace']);

    expect(result.get('/home/user/no-such-workspace')).toEqual([]);
  });
});

describe('ConversationSummaryIndex.list()', () => {
  it('derives the list metadata from a session file', async () => {
    await writeConversation('s-1.jsonl', conversationLines({ extra: ['{"type":"session_info","name":"  Named session  "}'] }));

    const summaries = await index.list(workspacePath);

    expect(summaries).toHaveLength(1);
    expect(summaries[0]).toMatchObject({
      id: 's-1',
      cwd: workspacePath,
      name: 'Named session',
      messageCount: 2,
      firstMessage: 'Hello world',
    });
    expect(summaries[0].created.toISOString()).toBe('2025-06-15T10:00:00.000Z');
    // modified is the most recent message activity, not the header time.
    expect(summaries[0].modified.toISOString()).toBe('2025-06-15T10:02:00.000Z');
    expect(summaries[0].path).toMatch(/s-1\.jsonl$/);
    expect(summaries[0]).not.toHaveProperty('allMessagesText');
  });

  it('matches pi SessionManager.list() on the same file (minus allMessagesText)', async () => {
    const filePath = await writeConversation('s-1.jsonl', conversationLines({ extra: ['{"type":"session_info","name":"Parity"}'] }));

    const ours = (await index.list(workspacePath))[0];
    const theirs = (await SessionManager.list(workspacePath, join(sessionDirFor(workspacePath, agentDir)))).find((s) => s.path === filePath);

    expect(theirs).toBeDefined();
    expect(ours.id).toBe(theirs!.id);
    expect(ours.cwd).toBe(theirs!.cwd);
    expect(ours.name).toBe(theirs!.name);
    expect(ours.messageCount).toBe(theirs!.messageCount);
    expect(ours.firstMessage).toBe(theirs!.firstMessage);
    expect(ours.created.getTime()).toBe(theirs!.created.getTime());
    expect(ours.modified.getTime()).toBe(theirs!.modified.getTime());
  });

  it('orders conversations by most recent activity', async () => {
    await writeConversation('old.jsonl', conversationLines({ id: 'old' }));
    await writeConversation(
      'new.jsonl',
      conversationLines({
        id: 'new',
        extra: ['{"type":"message","timestamp":"2025-06-16T09:00:00.000Z","message":{"role":"user","content":"later"}}'],
      }),
    );

    const summaries = await index.list(workspacePath);
    expect(summaries.map((s) => s.id)).toEqual(['new', 'old']);
  });

  it('ignores files that are not conversations', async () => {
    await writeConversation('s-1.jsonl', conversationLines());
    await writeConversation('garbage.jsonl', ['{"not":"a session"}']);
    await writeConversation('notes.jsonl', ['just some text']);

    const summaries = await index.list(workspacePath);
    expect(summaries.map((s) => s.id)).toEqual(['s-1']);
  });

  it('skips malformed lines without dropping the file', async () => {
    const lines = conversationLines();
    lines.splice(1, 0, 'this is not json');
    await writeConversation('s-1.jsonl', lines);

    const summaries = await index.list(workspacePath);
    expect(summaries).toHaveLength(1);
    expect(summaries[0].messageCount).toBe(2);
  });

  it('falls back to (no messages) and the header timestamp', async () => {
    await writeConversation('empty.jsonl', [`{"type":"session","id":"empty","timestamp":"2025-01-01T00:00:00.000Z","cwd":"${workspacePath}"}`]);

    const summaries = await index.list(workspacePath);
    expect(summaries[0].firstMessage).toBe('(no messages)');
    expect(summaries[0].messageCount).toBe(0);
    expect(summaries[0].modified.toISOString()).toBe('2025-01-01T00:00:00.000Z');
  });

  it('falls back to the file mtime when the header timestamp is unusable', async () => {
    const filePath = await writeConversation('no-time.jsonl', [`{"type":"session","id":"t","timestamp":"not-a-date","cwd":"${workspacePath}"}`]);

    const summaries = await index.list(workspacePath);
    const stats = await stat(filePath);
    expect(summaries[0].modified.getTime()).toBe(stats.mtime.getTime());
    // created is always a valid Date — every consumer formats it with
    // toISOString(), which throws on Invalid Date.
    expect(summaries[0].created.getTime()).toBe(stats.mtime.getTime());
  });

  it('falls back to the file mtime when the header carries no timestamp at all', async () => {
    const filePath = await writeConversation('no-time.jsonl', [`{"type":"session","id":"t","cwd":"${workspacePath}"}`]);

    const summaries = await index.list(workspacePath);
    const stats = await stat(filePath);
    expect(summaries[0].created.getTime()).toBe(stats.mtime.getTime());
  });

  it('uses the entry time when a message timestamp is outside the Date range', async () => {
    await writeConversation(
      's-1.jsonl',
      conversationLines({
        extra: ['{"type":"message","timestamp":"2025-06-17T12:00:00.000Z","message":{"role":"user","content":"later","timestamp":1e20}}'],
      }),
    );
    const [summary] = await index.list(workspacePath);
    expect(summary.modified.toISOString()).toBe('2025-06-17T12:00:00.000Z');
  });

  it('rejects a strict listing when file metadata cannot be read', async () => {
    await writeConversation('ok.jsonl', conversationLines());
    const loop = join(sessionDirFor(workspacePath, agentDir), 'loop.jsonl');
    await symlink(loop, loop);
    await expect(index.list(workspacePath, { failOnError: true })).rejects.toThrow(/session file/);
  });

  it('skips a malformed message entry instead of rejecting the session file', async () => {
    const lines = conversationLines();
    lines.splice(1, 0, '{"type":"message","message":null}', '{"type":"message"}');
    await writeConversation('s-1.jsonl', lines);

    const summaries = await index.list(workspacePath);
    expect(summaries.map((s) => s.id)).toEqual(['s-1']);
    expect(summaries[0].firstMessage).toBe('Hello world');
  });

  it('surfaces a per-file read failure instead of silently dropping the conversation', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await writeConversation('s-ok.jsonl', conversationLines({ id: 'ok' }));
      // A directory with a .jsonl name: it passes the listing filter and its
      // summary read fails, without touching the healthy sibling.
      await mkdir(join(sessionDirFor(workspacePath, agentDir), 'bad.jsonl'), { recursive: true });

      await expect(index.list(workspacePath, { failOnError: true })).rejects.toThrow(/session file/);
      expect((await index.list(workspacePath)).map((s) => s.id)).toEqual(['ok']);
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it('never caches a failed summary: the omission is retried until the file is readable', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const badPath = join(sessionDirFor(workspacePath, agentDir), 'bad.jsonl');
      await mkdir(badPath, { recursive: true });
      expect(await index.list(workspacePath)).toEqual([]);

      // The failure is not pinned: replacing the unreadable entry with a
      // session file is seen on the very next listing (same path — the cache
      // key — would hit if the failure had been cached).
      await rm(badPath, { recursive: true, force: true });
      await writeConversation('bad.jsonl', conversationLines({ id: 'healed' }));

      expect((await index.list(workspacePath)).map((s) => s.id)).toEqual(['healed']);
    } finally {
      warn.mockRestore();
    }
  });

  it('takes the latest session_info name, and an explicit clear drops it', async () => {
    await writeConversation('s-1.jsonl', conversationLines({ extra: ['{"type":"session_info","name":"First"}', '{"type":"session_info","name":"Second"}'] }));
    expect((await index.list(workspacePath))[0].name).toBe('Second');

    const cleared = new ConversationSummaryIndex(agentDir);
    await writeConversation('s-2.jsonl', conversationLines({ id: 's-2', extra: ['{"type":"session_info","name":"First"}', '{"type":"session_info"}'] }));
    const summary = (await cleared.list(workspacePath)).find((s) => s.id === 's-2');
    expect(summary?.name).toBeUndefined();
  });

  it('returns [] when the session directory does not exist', async () => {
    await expect(index.list('/no/such/workspace')).resolves.toEqual([]);
  });
});

describe('ConversationSummaryIndex caching', () => {
  it('serves an unchanged listing from cached objects (no reparse)', async () => {
    await writeConversation('s-1.jsonl', conversationLines());

    const first = await index.list(workspacePath);
    const second = await index.list(workspacePath);

    expect(second[0]).toBe(first[0]); // same object identity = cache hit
  });

  it('reparses only the file that changed', async () => {
    const changed = await writeConversation('changed.jsonl', conversationLines({ id: 'changed' }));
    await writeConversation('untouched.jsonl', conversationLines({ id: 'untouched' }));

    const before = await index.list(workspacePath);
    const untouchedBefore = before.find((s) => s.id === 'untouched');

    await appendFile(changed, '{"type":"message","timestamp":"2025-06-17T10:00:00.000Z","message":{"role":"user","content":"appended"}}\n', 'utf8');

    const after = await index.list(workspacePath);
    expect(after.find((s) => s.id === 'changed')?.messageCount).toBe(3);
    expect(after.find((s) => s.id === 'untouched')).toBe(untouchedBefore); // untouched served from cache
  });

  it('drops deleted files from the next listing', async () => {
    const filePath = await writeConversation('s-1.jsonl', conversationLines());
    await writeConversation('s-2.jsonl', conversationLines({ id: 's-2' }));
    expect(await index.list(workspacePath)).toHaveLength(2);

    await unlink(filePath);
    expect((await index.list(workspacePath)).map((s) => s.id)).toEqual(['s-2']);
  });

  it('shares one listing between concurrent callers', async () => {
    await writeConversation('s-1.jsonl', conversationLines());
    const [a, b] = await Promise.all([index.list(workspacePath), index.list(workspacePath)]);
    expect(a[0]).toBe(b[0]);
  });

  it('incrementally tail-reads appended entries and falls back to full reparse on rewrite', async () => {
    const filePath = await writeConversation('grow.jsonl', [`{"type":"session","id":"grow","timestamp":"2025-06-15T10:00:00.000Z","cwd":"${workspacePath}"}`]);
    const initial = await index.list(workspacePath);
    expect(initial[0]).toMatchObject({ id: 'grow', messageCount: 0, firstMessage: '(no messages)', name: undefined });

    await appendFile(
      filePath,
      '{"type":"message","timestamp":"2025-06-16T10:00:00.000Z","message":{"role":"user","content":"First user prompt"}}\n' + '{"type":"session_info","name":"Tail Renamed"}\n',
      'utf8',
    );
    const grown = await index.list(workspacePath);
    expect(grown[0]).toMatchObject({ id: 'grow', messageCount: 1, firstMessage: 'First user prompt', name: 'Tail Renamed' });
    expect(grown[0].modified.toISOString()).toBe('2025-06-16T10:00:00.000Z');

    // Truncating/rewriting to a smaller file must fall back to a full reparse.
    await writeFile(filePath, `{"type":"session","id":"grow","timestamp":"2025-06-15T10:00:00.000Z","cwd":"${workspacePath}"}\n`, 'utf8');
    const truncated = await index.list(workspacePath);
    expect(truncated[0]).toMatchObject({ id: 'grow', messageCount: 0, firstMessage: '(no messages)', name: undefined });
  });
});
