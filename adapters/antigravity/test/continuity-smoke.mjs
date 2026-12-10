import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { client, ndJsonStream, PROTOCOL_VERSION } from '@agentclientprotocol/sdk';

const root = await mkdtemp(join(tmpdir(), 'pimote-antigravity-smoke-'));
const cwd = join(root, 'workspace');
const executable = process.argv[2] ?? 'agy';
const env = { ...process.env };
for (const key of ['GEMINI_API_KEY', 'GOOGLE_API_KEY', 'AGY_ADC_AUTH', 'PIMOTE_ANTIGRAVITY_AUTH']) {
  delete env[key];
}

async function withAgent(run) {
  const child = spawn(executable, ['acp', '--process-per-session'], { cwd, env, stdio: ['pipe', 'pipe', 'inherit'], detached: true });
  const closed = new Promise((resolve) => {
    child.once('close', resolve);
  });
  const updates = [];
  let cancelOnText;
  const connection = client()
    .onRequest('session/request_permission', () => ({ outcome: { outcome: 'cancelled' } }))
    .onNotification('session/update', ({ params: { sessionId, update } }) => {
      updates.push(update);
      if (cancelOnText?.sessionId === sessionId && !cancelOnText.sent && update.sessionUpdate === 'agent_message_chunk') {
        cancelOnText.sent = connection.agent.notify('session/cancel', { sessionId });
        void cancelOnText.sent.catch((error) => connection.close(error));
      }
    })
    .connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  child.once('error', (error) => connection.close(error));
  const request = (method, params) => connection.agent.request(method, params, { signal: AbortSignal.timeout(45_000) });
  const killGroup = (signal) => {
    if (!child.pid) {
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== 'ESRCH') {
        throw error;
      }
    }
  };
  const text = (kind) => updates.map((update) => (update.sessionUpdate === kind && update.content.type === 'text' ? update.content.text : '')).join('');
  async function prompt(sessionId, input) {
    updates.length = 0;
    const { stopReason } = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: input }] });
    return { stopReason, reply: text('agent_message_chunk').trim() };
  }
  try {
    const info = await request('initialize', { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
    assert.equal(info.protocolVersion, PROTOCOL_VERSION);
    return await run({
      info,
      request,
      prompt,
      text,
      async cancelPrompt(sessionId) {
        cancelOnText = { sessionId };
        try {
          const { stopReason } = await prompt(sessionId, 'Without using tools or making edits, slowly list 500 distinct words. Do not summarize.');
          assert.ok(cancelOnText.sent, 'The turn ended before the driver sent session/cancel');
          await cancelOnText.sent;
          assert.equal(stopReason, 'cancelled', 'The prompt did not stop with ACP cancellation');
        } finally {
          cancelOnText = undefined;
        }
      },
    });
  } finally {
    connection.close();
    killGroup('SIGTERM');
    const timer = setTimeout(() => killGroup('SIGKILL'), 1000);
    await closed;
    clearTimeout(timer);
    killGroup('SIGKILL');
  }
}

try {
  await mkdir(cwd);
  const marker = randomBytes(6).toString('hex');
  const sessionId = await withAgent(async ({ info, request, prompt, cancelPrompt }) => {
    console.log(`${info.agentInfo?.name ?? 'Agent'} ${info.agentInfo?.version ?? 'unknown'}; ACP v${info.protocolVersion}`);
    console.log(`Advertised: session/load=${info.agentCapabilities?.loadSession === true}; HTTP MCP=${info.agentCapabilities?.mcpCapabilities?.http === true}`);
    assert.equal(info.agentCapabilities?.loadSession, true, 'The agent does not advertise session/load');
    const { sessionId } = await request('session/new', { cwd, mcpServers: [] });
    const first = await prompt(sessionId, `Remember the test token ${marker} for later. Do not use tools. Reply with only the token, with no formatting.`);
    assert.equal(first.reply, marker, 'The first prompt did not return the requested token');
    console.log('PASS: generated a reply using cached sign-in');
    await cancelPrompt(sessionId);
    assert.equal((await prompt(sessionId, 'Reply with only the test token I asked you to remember. Do not use tools.')).reply, marker);
    console.log('PASS: cancelled an active prompt and sent a follow-up in the same session');
    return sessionId;
  });
  await withAgent(async ({ request, prompt, text }) => {
    await request('session/load', { sessionId, cwd, mcpServers: [] });
    assert.ok(text('user_message_chunk').includes(marker), 'The agent did not replay the original prompt');
    assert.ok(text('agent_message_chunk').includes(marker), 'The agent did not replay the original answer');
    assert.equal((await prompt(sessionId, 'Reply with only the test token I asked you to remember. Do not use tools.')).reply, marker);
    console.log('PASS: a fresh ACP process replayed the conversation and recalled the token without a resend');
  });
} finally {
  await rm(root, { recursive: true, force: true });
}
