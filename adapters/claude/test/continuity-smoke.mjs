import { randomBytes } from 'node:crypto';
import { mkdtemp, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createClaudeExtension } from '../dist/index.js';

const apiKeyFile = process.env.PIMOTE_CLAUDE_API_KEY_FILE;
if (!apiKeyFile || !process.argv.includes('--confirm-paid')) {
  throw new Error('Set PIMOTE_CLAUDE_API_KEY_FILE and pass --confirm-paid to run two billable model prompts.');
}

const root = await mkdtemp(join(tmpdir(), 'pimote-claude-smoke-'));
const cwd = join(root, 'workspace');
const sessions = [];
const marker = randomBytes(8).toString('hex');
const model = process.env.PIMOTE_CLAUDE_MODEL || 'haiku';

async function check(harness, externalId) {
  const text = [];
  const usage = [];
  const session = await harness.open({
    cwd,
    externalId,
    signal: AbortSignal.timeout(90_000),
    mcpServers: [],
    requestPermission: async () => false,
    emit(event) {
      if (event.type === 'text') {
        text.push(event.text);
      }
      if (event.type === 'turn_usage') {
        usage.push(event);
      }
    },
    onExit: () => console.error('Claude Agent exited.'),
  });
  try {
    if (externalId && session.externalId !== externalId) {
      throw new Error('Conversation ID changed on resume.');
    }
    if (text.length) {
      throw new Error('Opening replayed prior display history.');
    }
    const prompt = externalId
      ? 'What was the random test token? Reply only with the exact token, no formatting or tools.'
      : `Remember the random test token ${marker}. Reply only with the exact token, no formatting or tools.`;
    const outcome = await session.prompt(prompt);
    if (outcome !== 'completed') {
      throw new Error('Claude did not complete the prompt. Check API access and available quota.');
    }
    if (text.join('').trim() !== marker) {
      throw new Error('The response did not match the expected test token.');
    }
    console.log(externalId ? 'PASS: exact resume and recall' : 'PASS: first reply', {
      tokens: usage.at(-1)?.tokens.total,
      estimatedConversationUsd: usage.at(-1)?.lifetimeCostUsd,
    });
    return session.externalId;
  } finally {
    await session.dispose();
  }
}

try {
  await mkdir(cwd);
  await createClaudeExtension({ apiKeyFile, home: join(root, 'state'), model, maxBudgetUsd: 0.25 })({ sessions: { registerHarness: (harness) => sessions.push(harness) } });
  const [harness] = sessions;
  const id = await check(harness);
  await check(harness, id);
} finally {
  await rm(root, { recursive: true, force: true });
}
