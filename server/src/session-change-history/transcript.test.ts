import { execFile } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangeHistory } from './log.js';

let directory: string;
let rootFile: string;

const assistant = (text: string) => ({
  role: 'assistant',
  content: [
    { type: 'text', text },
    { type: 'toolCall', id: 'call-1', name: 'read', arguments: { path: 'file.txt' } },
  ],
  stopReason: 'stop',
  timestamp: 1,
});

function history(source: { sessionId: string; messageEntryId: string; turnEndEntryId?: string; sessionFile?: string } | null): ChangeHistory {
  return {
    id: 'root',
    rootSessionId: 'root-session',
    location: { folderPath: directory, sessionFilePath: rootFile },
    scope: [],
    points: [
      { id: 1, timestamp: '2026-01-01T00:00:00.000Z', source: null, observations: {} },
      { id: 2, timestamp: '2026-01-01T00:00:01.000Z', source, observations: {} },
    ],
  };
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'history-transcript-'));
  rootFile = join(directory, 'root.jsonl');
  const entries = [
    { type: 'session', version: 3, id: 'root-session', timestamp: '2026-01-01T00:00:00.000Z', cwd: directory },
    {
      type: 'message',
      id: 'user',
      parentId: null,
      timestamp: '2026-01-01T00:00:01.000Z',
      message: {
        role: 'user',
        content: [
          { type: 'text', text: 'Start' },
          { type: 'image', mimeType: 'image/png', data: 'aW1hZ2U=' },
        ],
        timestamp: 1,
      },
    },
    { type: 'message', id: 'abandoned', parentId: 'user', timestamp: '2026-01-01T00:00:02.000Z', message: assistant('Earlier branch') },
    { type: 'message', id: 'active', parentId: 'user', timestamp: '2026-01-01T00:00:03.000Z', message: assistant('Current branch') },
  ];
  await writeFile(rootFile, entries.map((entry) => JSON.stringify(entry)).join('\n'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('read-only recorded transcripts', () => {
  it('projects the exact abandoned branch with native content without modifying the source', async () => {
    const before = await readFile(rootFile);
    const { readChangeTranscript } = await import('./transcript.js');
    const result = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'abandoned' }), 2, { rootSessionFile: rootFile });
    expect(result).toMatchObject({ kind: 'available', sessionId: 'root-session', entryId: 'abandoned', branch: 'abandoned' });
    if (result.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(result.messages.map((message) => message.entryId)).toEqual(expect.arrayContaining(['user', 'abandoned']));
    expect(result.messages.some((message) => message.entryId === 'active')).toBe(false);
    const user = result.messages.find((message) => message.entryId === 'user');
    const anchor = result.messages.find((message) => message.entryId === 'abandoned');
    expect(user?.content).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: 'image', image: expect.objectContaining({ mimeType: 'image/png', url: expect.stringMatching(/^\/i\//) }) })]),
    );
    expect(anchor?.content).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: 'text', text: 'Earlier branch' }),
        expect.objectContaining({ type: 'tool_call', toolCallId: 'call-1', toolName: 'read' }),
      ]),
    );
    expect(await readFile(rootFile)).toEqual(before);
  });

  it('includes only the anchored turn results from its original branch', async () => {
    const timestamp = '2026-01-01T00:00:04.000Z';
    const anchor = {
      role: 'assistant',
      content: [
        { type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'file.txt' } },
        { type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'false' } },
      ],
      stopReason: 'toolUse',
      timestamp: 1,
    };
    const result = (toolCallId: string, toolName: string, text: string, isError = false) => ({
      role: 'toolResult',
      toolCallId,
      toolName,
      content: [{ type: 'text', text }],
      isError,
      timestamp: 1,
    });
    const entries = [
      { type: 'session', version: 3, id: 'root-session', timestamp, cwd: directory },
      { type: 'message', id: 'anchor', parentId: null, timestamp, message: anchor },
      { type: 'message', id: 'read-result', parentId: 'anchor', timestamp, message: result('read-1', 'read', 'original file') },
      { type: 'message', id: 'bash-result', parentId: 'read-result', timestamp, message: result('bash-1', 'bash', 'command failed', true) },
      { type: 'message', id: 'next', parentId: 'bash-result', timestamp, message: assistant('Next turn') },
      { type: 'message', id: 'other-branch', parentId: 'anchor', timestamp, message: result('read-1', 'read', 'different branch') },
    ];
    await writeFile(rootFile, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    const before = await readFile(rootFile);
    const { readChangeTranscript } = await import('./transcript.js');
    const transcript = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'anchor', turnEndEntryId: 'bash-result' }), 2, {
      rootSessionFile: rootFile,
    });
    expect(transcript).toMatchObject({ kind: 'available', entryId: 'anchor' });
    if (transcript.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(transcript.messages.map((message) => message.entryId)).toEqual(['anchor', 'read-result', 'bash-result']);
    expect(transcript.messages[1].content).toEqual([expect.objectContaining({ type: 'tool_result', toolCallId: 'read-1', result: 'original file' })]);
    expect(transcript.messages[2].content).toEqual([expect.objectContaining({ type: 'tool_result', toolCallId: 'bash-1', result: 'command failed', isError: true })]);
    expect(await readFile(rootFile)).toEqual(before);
  });

  it('keeps a persisted chat post and its surrounding turn result in order', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    const entries = [
      { type: 'session', version: 3, id: 'root-session', timestamp, cwd: directory },
      { type: 'message', id: 'anchor', parentId: null, timestamp, message: assistant('Anchor') },
      {
        type: 'custom',
        id: 'post',
        parentId: 'anchor',
        timestamp,
        customType: 'pimote:chat-post',
        data: { submission: { id: 'queued-post', username: 'Ada' }, message: 'Queued chat post', delivery: 'nextTurn', timestamp: 1 },
      },
      {
        type: 'message',
        id: 'result',
        parentId: 'post',
        timestamp,
        message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'Saved output' }], isError: false, timestamp: 1 },
      },
    ];
    await writeFile(rootFile, entries.map((entry) => JSON.stringify(entry)).join('\n'));
    const { readChangeTranscript } = await import('./transcript.js');
    const transcript = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'anchor', turnEndEntryId: 'result' }), 2, { rootSessionFile: rootFile });
    expect(transcript).toMatchObject({ kind: 'available', entryId: 'anchor' });
    if (transcript.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(transcript.messages.map((message) => message.entryId)).toEqual(['anchor', 'post', 'result']);
    expect(transcript.messages[1]).toMatchObject({ role: 'user', submissionId: 'queued-post', username: 'Ada' });
    expect(transcript.messages[2].content).toEqual([expect.objectContaining({ type: 'tool_result', result: 'Saved output' })]);
  });

  it('uses an exact turn end and never guesses between legacy result branches', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    const result = (text: string) => ({ role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text }], isError: false, timestamp: 1 });
    await writeFile(
      rootFile,
      [
        { type: 'session', version: 3, id: 'root-session', timestamp, cwd: directory },
        { type: 'message', id: 'anchor', parentId: null, timestamp, message: assistant('Anchor') },
        { type: 'message', id: 'first-result', parentId: 'anchor', timestamp, message: result('First branch') },
        { type: 'message', id: 'next-assistant', parentId: 'first-result', timestamp, message: assistant('Later turn') },
        { type: 'message', id: 'second-result', parentId: 'anchor', timestamp, message: result('Second branch') },
        { type: 'message', id: 'next-user', parentId: 'second-result', timestamp, message: { role: 'user', content: 'Next user', timestamp: 1 } },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n'),
    );
    const { ChangeTranscriptReader } = await import('./transcript.js');
    const source = { sessionId: 'root-session', messageEntryId: 'anchor' };
    const read = async (turnEndEntryId?: string) => new ChangeTranscriptReader(history({ ...source, turnEndEntryId }), { rootSessionFile: rootFile });
    const legacy = await (await read()).read(2);
    expect(legacy).toMatchObject({ kind: 'available', entryId: 'anchor' });
    if (legacy.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(legacy.messages.map((message) => message.entryId)).toEqual(['anchor']);
    const exact = await (await read('second-result')).read(2);
    expect(exact).toMatchObject({ kind: 'available', entryId: 'anchor' });
    if (exact.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(exact.messages.map((message) => message.entryId)).toEqual(['anchor', 'second-result']);
    const otherBranch = new ChangeTranscriptReader(history({ ...source, turnEndEntryId: 'first-result' }), {
      rootSessionFile: rootFile,
      liveBranchIds: ['anchor', 'second-result', 'next-user'],
    });
    expect(await otherBranch.anchor(2)).toMatchObject({ kind: 'available', entryId: 'anchor', turnEndEntryId: 'first-result', branch: 'abandoned' });
    expect(await otherBranch.read(2)).toMatchObject({ kind: 'available', entryId: 'anchor', branch: 'abandoned' });
    const currentBranch = new ChangeTranscriptReader(history({ ...source, turnEndEntryId: 'second-result' }), {
      rootSessionFile: rootFile,
      liveBranchIds: ['anchor', 'second-result', 'next-user'],
    });
    expect(await currentBranch.anchor(2)).toMatchObject({ kind: 'available', entryId: 'anchor', turnEndEntryId: 'second-result', branch: 'current' });
    for (const end of ['missing', 'next-assistant', 'next-user']) {
      const reader = await read(end);
      expect(await reader.anchor(2)).toEqual({ kind: 'unavailable' });
      expect(await reader.read(2)).toEqual({ kind: 'unavailable' });
    }
    const foreign = new ChangeTranscriptReader(history({ sessionId: 'root-session', messageEntryId: 'next-assistant', turnEndEntryId: 'second-result' }), {
      rootSessionFile: rootFile,
    });
    expect(await foreign.anchor(2)).toEqual({ kind: 'unavailable' });
  });

  it('includes uniquely identified results from legacy turns', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    await writeFile(
      rootFile,
      [
        { type: 'session', version: 3, id: 'root-session', timestamp, cwd: directory },
        { type: 'message', id: 'anchor', parentId: null, timestamp, message: assistant('Anchor') },
        {
          type: 'message',
          id: 'result',
          parentId: 'anchor',
          timestamp,
          message: { role: 'toolResult', toolCallId: 'call-1', toolName: 'read', content: [{ type: 'text', text: 'Saved output' }], isError: false, timestamp: 1 },
        },
        { type: 'message', id: 'next', parentId: 'result', timestamp, message: assistant('Next turn') },
        { type: 'message', id: 'other', parentId: 'anchor', timestamp, message: assistant('Another branch') },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n'),
    );
    const { readChangeTranscript } = await import('./transcript.js');
    const transcript = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'anchor' }), 2, { rootSessionFile: rootFile });
    expect(transcript).toMatchObject({ kind: 'available', entryId: 'anchor' });
    if (transcript.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(transcript.messages.map((message) => message.entryId)).toEqual(['anchor', 'result']);
  });

  it('uses an existing live leaf for branch classification without moving it', async () => {
    const { readChangeTranscript } = await import('./transcript.js');
    const result = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'abandoned' }), 2, {
      rootSessionFile: rootFile,
      liveLeafId: 'abandoned',
    });
    expect(result).toMatchObject({ kind: 'available', branch: 'current', entryId: 'abandoned' });
    const duringAppend = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'abandoned' }), 2, {
      rootSessionFile: rootFile,
      liveLeafId: 'not-yet-persisted',
      liveBranchIds: ['user', 'abandoned', 'not-yet-persisted'],
    });
    expect(duringAppend).toMatchObject({ kind: 'available', branch: 'current', entryId: 'abandoned' });
  });

  it('resolves a child from its recorded source and refuses missing or mismatched entries', async () => {
    const childFile = join(directory, 'child.jsonl');
    await writeFile(
      childFile,
      [
        JSON.stringify({ type: 'session', version: 3, id: 'child', timestamp: '2026-01-01T00:00:00.000Z', cwd: directory }),
        JSON.stringify({ type: 'message', id: 'child-entry', parentId: null, timestamp: '2026-01-01T00:00:01.000Z', message: assistant('Child turn') }),
      ].join('\n'),
    );
    const { readChangeTranscript } = await import('./transcript.js');
    const source = { sessionId: 'child', messageEntryId: 'child-entry', sessionFile: childFile };
    expect(await readChangeTranscript(history(source), 2, { rootSessionFile: rootFile })).toMatchObject({ kind: 'available', sessionId: 'child', entryId: 'child-entry' });
    expect(await readChangeTranscript(history({ ...source, sessionId: 'different-child' }), 2, { rootSessionFile: rootFile })).toMatchObject({ kind: 'unavailable' });
    expect(await readChangeTranscript(history({ ...source, messageEntryId: 'missing' }), 2, { rootSessionFile: rootFile })).toMatchObject({ kind: 'unavailable' });
    expect(await readChangeTranscript(history(source), 1, { rootSessionFile: rootFile })).toMatchObject({ kind: 'unavailable' });
  });

  it('classifies a child against a matching live branch, then falls back to its persisted leaf', async () => {
    const childFile = join(directory, 'child.jsonl');
    const timestamp = '2026-01-01T00:00:00.000Z';
    await writeFile(
      childFile,
      [
        { type: 'session', version: 3, id: 'child', timestamp, cwd: directory },
        { type: 'message', id: 'older', parentId: null, timestamp, message: assistant('Earlier') },
        { type: 'message', id: 'newer', parentId: 'older', timestamp, message: assistant('Later') },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n'),
    );
    const source = { sessionId: 'child', messageEntryId: 'newer', sessionFile: childFile, childPath: ['worker'] };
    const { readChangeTranscript } = await import('./transcript.js');
    const before = await readFile(childFile);
    const lookup = vi.fn(() => ['older']);
    expect(await readChangeTranscript(history(source), 2, { rootSessionFile: rootFile, liveChildBranchIds: lookup })).toMatchObject({ kind: 'available', branch: 'abandoned' });
    expect(lookup).toHaveBeenCalledWith(source);
    expect(await readChangeTranscript(history(source), 2, { rootSessionFile: rootFile, liveChildBranchIds: () => undefined })).toMatchObject({
      kind: 'available',
      branch: 'current',
    });
    expect(await readFile(childFile)).toEqual(before);
  });

  it('reports missing and cyclic ancestry as unavailable across repeated anchor reads', async () => {
    const timestamp = '2026-01-01T00:00:00.000Z';
    await writeFile(
      rootFile,
      [
        { type: 'session', version: 3, id: 'root-session', timestamp, cwd: directory },
        { type: 'message', id: 'cycle-a', parentId: 'cycle-b', timestamp, message: assistant('A') },
        { type: 'message', id: 'cycle-b', parentId: 'cycle-a', timestamp, message: assistant('B') },
        { type: 'message', id: 'missing', parentId: 'gone', timestamp, message: assistant('Missing') },
        { type: 'message', id: 'valid', parentId: null, timestamp, message: assistant('Valid') },
      ]
        .map((entry) => JSON.stringify(entry))
        .join('\n'),
    );
    const base = history(null);
    const points = ['cycle-a', 'cycle-b', 'missing', 'valid'].map((messageEntryId, index) => ({
      id: index + 2,
      timestamp,
      source: { sessionId: 'root-session', messageEntryId },
      observations: {},
    }));
    const { ChangeTranscriptReader } = await import('./transcript.js');
    const reader = new ChangeTranscriptReader({ ...base, points: [base.points[0], ...points] }, { rootSessionFile: rootFile });
    const anchors = await Promise.all(points.map((point) => reader.anchor(point.id)));
    expect(anchors.map((anchor) => anchor.kind)).toEqual(['unavailable', 'unavailable', 'unavailable', 'available']);
    expect(await reader.read(5)).toMatchObject({ kind: 'available', entryId: 'valid' });
  });

  it.skipIf(process.platform === 'win32')('validates a session header without waiting for the transcript to finish', async () => {
    const fifo = join(directory, 'session.fifo');
    await promisify(execFile)('mkfifo', [fifo]);
    const writer = createWriteStream(fifo);
    writer.on('error', () => undefined);
    const { matchesSessionFile } = await import('./transcript.js');
    const result = matchesSessionFile(fifo, 'root-session');
    writer.write(`${JSON.stringify({ type: 'session', id: 'root-session' })}\n`);
    let completed: boolean | 'timeout';
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      completed = await Promise.race([
        result,
        new Promise<'timeout'>((resolve) => {
          timer = setTimeout(() => resolve('timeout'), 2000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
      writer.end();
      await result;
    }
    expect(completed).toBe(true);
  });

  it('checks the first valid header without modifying the session', async () => {
    const { matchesSessionFile } = await import('./transcript.js');
    const header = JSON.stringify({ type: 'session', id: 'root-session' });
    await writeFile(rootFile, `\n{broken\n${header}`);
    const before = await readFile(rootFile);
    expect(await matchesSessionFile(rootFile, 'root-session')).toBe(true);
    expect(await matchesSessionFile(rootFile, 'other-session')).toBe(false);
    expect(await readFile(rootFile)).toEqual(before);
    await writeFile(rootFile, `null\n${header}\n`);
    expect(await matchesSessionFile(rootFile, 'root-session')).toBe(false);
    await rm(rootFile);
    expect(await matchesSessionFile(rootFile, 'root-session')).toBe(false);
  });

  it('keeps a recorded anchor visible even when a later compaction omits it', async () => {
    await writeFile(
      rootFile,
      `\n${JSON.stringify({ type: 'compaction', id: 'compact', parentId: 'active', timestamp: '2026-01-01T00:00:04.000Z', firstKeptEntryId: 'compact', summary: 'Summary', tokensBefore: 10 })}\n`,
      { flag: 'a' },
    );
    const { readChangeTranscript } = await import('./transcript.js');
    const result = await readChangeTranscript(history({ sessionId: 'root-session', messageEntryId: 'active' }), 2, { rootSessionFile: rootFile });
    expect(result).toMatchObject({ kind: 'available', branch: 'current', entryId: 'active' });
    if (result.kind !== 'available') {
      throw new Error('Transcript unavailable');
    }
    expect(result.messages.some((message) => message.entryId === 'active')).toBe(true);
  });
});
