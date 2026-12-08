import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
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

function history(source: { sessionId: string; messageEntryId: string; sessionFile?: string } | null): ChangeHistory {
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
