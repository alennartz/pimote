// From the repo root after npm run build:shared, pass individual conversation paths:
//   node_modules/.bin/tsx server/scripts/benchmark-transcript.ts CONVERSATION.jsonl [...]
// To sample the three local conversations with the most usage records (requires jq):
//   pi-parse usage --per-session '~/.pi/agent/sessions/*/*.jsonl' 2>/dev/null |
//     jq -sj 'sort_by(.totals.entries) | reverse | .[:3][] | .conversation.path, "\u0000"' |
//     xargs -0 node_modules/.bin/tsx server/scripts/benchmark-transcript.ts
//
// Times include projection and JSON.stringify, not conversation loading, final byte counting,
// extension renderers, transport, or client work. Full is the compaction-aware
// message array; windows include branch metadata and light message previews.
import { execFileSync } from 'node:child_process';
import { parseSessionEntries, SessionManager } from '@earendil-works/pi-coding-agent';
import type { FileEntry } from '@earendil-works/pi-coding-agent';
import type { TranscriptQuery } from '../../shared/dist/index.js';
import { mapContextEntries } from '../src/message-mapper.js';
import { projectChatEntries } from '../src/conversation-chat-posts.js';
import { createTranscriptHistory } from '../src/transcript-history.js';

function load(path: string) {
  const jsonl = execFileSync('pi-parse', ['filter', '--', path], {
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const entries = parseSessionEntries(jsonl);
  if (entries[0]?.type !== 'session' || entries.length < 2 || entries.slice(1).some((entry) => entry.type === 'session')) {
    throw new Error('Expected one nonempty conversation');
  }
  return entries;
}

function median(samples: Array<number>) {
  const middle = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
  return Math.round(middle * 1000) / 1000;
}

const visible = () => false;

function benchmark(entries: Array<FileEntry>, query?: TranscriptQuery) {
  const cold: Array<number> = [];
  const hot: Array<number> = [];
  let bytes = 0;
  let messages = 0;
  for (let trial = 0; trial < 5; trial++) {
    const manager = SessionManager.inMemory(undefined, undefined, entries);
    let history: ReturnType<typeof createTranscriptHistory> | undefined;
    for (let read = 0; read < 4; read++) {
      const start = performance.now();
      const result = query
        ? (history ??= createTranscriptHistory(manager, visible)).window(query)
        : mapContextEntries(projectChatEntries(manager.buildContextEntries(), manager.getBranch()), visible);
      const json = JSON.stringify(result);
      (read === 0 ? cold : hot).push(performance.now() - start);
      if (!trial && !read) {
        bytes = Buffer.byteLength(json);
        messages = Array.isArray(result) ? result.length : result.entries.filter((entry) => entry.message).length;
      }
    }
  }
  return { messages, bytes, coldMs: median(cold), hotMs: median(hot) };
}

// Avoid repeated mapper warnings and terminal I/O inside the timed projection.
console.warn = () => {};
const paths = process.argv.slice(2);
if (!paths.length) {
  console.error('Usage: tsx server/scripts/benchmark-transcript.ts CONVERSATION.jsonl [...]');
  process.exit(1);
}
console.log(`Node ${process.version}; median projection + JSON.stringify; cold = 5 first reads on fresh in-memory managers, hot = 15 repeat reads`);
for (const [index, path] of paths.entries()) {
  try {
    const entries = load(path);
    const branch = SessionManager.inMemory(undefined, undefined, entries).getBranch();
    console.log(`Conversation ${index + 1}: ${branch.length} branch entries, ${branch.filter((e) => e.type === 'compaction').length} compactions`);
    console.table({
      full: benchmark(entries),
      tail: benchmark(entries, { anchor: { kind: 'tail' }, count: 12 }),
      previousUser: benchmark(entries, { anchor: { kind: 'previous', role: 'user' }, count: 1 }),
    });
  } catch {
    // Neither pi-parse diagnostics nor projection errors should expose conversation data.
    console.error(`Conversation ${index + 1}: unable to load or benchmark. Check pi-parse and the input conversation.`);
    process.exitCode = 1;
  }
}
