#!/usr/bin/env node
// Cross-repository smoke for subagent cards: real my-pi in a real Pimote
// server with a scripted model.
//
// Usage:
//   MY_PI_PATH=/path/to/my-pi node tools/manual-test/subagents/run.mjs
//
// Optional environment variables:
//   KEEP_SANDBOX=1     keep the temp HOME, sessions, and server log
//   SMOKE_TIMEOUT_MS   per-wait timeout in milliseconds (default 30000)
//
// See README.md in this directory.

import { existsSync, statSync, readdirSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { REPO_ROOT, freePort, gitInit, startPimote, stopPimote, waitForListening } from '../lib/sandbox.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FAUX_EXTENSION = join(HERE, 'faux-model.js');
const WAIT_MS = Number(process.env.SMOKE_TIMEOUT_MS ?? 30_000);
const QUIET_MS = 800;

// ---------------------------------------------------------------------------
// Preconditions
// ---------------------------------------------------------------------------

function preconditionFailure(message) {
  console.error(`[subagents-smoke] ${message}`);
  process.exit(2);
}

function checkPreconditions() {
  const myPiPath = process.env.MY_PI_PATH;
  if (!myPiPath) {
    preconditionFailure('MY_PI_PATH is not set. Point it at a my-pi checkout, e.g. MY_PI_PATH=$HOME/repos/my-pi node tools/manual-test/subagents/run.mjs');
  }
  const root = pathResolve(myPiPath);
  const extension = join(root, 'extensions', 'subagents');
  if (!existsSync(join(extension, 'index.ts'))) {
    preconditionFailure(`MY_PI_PATH=${root} has no extensions/subagents/index.ts.`);
  }
  if (!existsSync(join(root, 'node_modules', '@pimote', 'sdk'))) {
    preconditionFailure(`${root}/node_modules/@pimote/sdk is missing. Run npm install (and npm run link:pimote-sdk) in my-pi.`);
  }
  const cli = join(REPO_ROOT, 'server', 'dist', 'cli.js');
  if (!existsSync(cli)) {
    preconditionFailure('server/dist/cli.js is missing. Build first: npm run build:shared && npm run build --workspace=@pimote/sdk && npm run build --workspace=@pimote/server');
  }
  const built = statSync(cli).mtimeMs;
  const srcDir = join(REPO_ROOT, 'server', 'src');
  const stale = readdirSync(srcDir).filter((name) => name.endsWith('.ts') && !name.endsWith('.test.ts') && statSync(join(srcDir, name)).mtimeMs > built);
  if (stale.length > 0) {
    console.warn(
      `[subagents-smoke] warning: server/dist is older than ${stale.length} source file(s) (${stale.slice(0, 3).join(', ')}…). Rebuild the server to test the working tree.`,
    );
  }
  return { myPiPath: root, subagentsExtension: extension };
}

// ---------------------------------------------------------------------------
// Small utilities
// ---------------------------------------------------------------------------

const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

async function waitFor(label, fact, timeoutMs = WAIT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fact()) {
      return;
    }
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .filter((key) => value[key] !== undefined)
        .sort()
        .map((key) => [key, canonical(value[key])]),
    );
  }
  return value;
}

function sameJson(left, right) {
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right));
}

function clip(value, length = 600) {
  const text = JSON.stringify(canonical(value));
  return text === undefined ? 'undefined' : text.length > length ? `${text.slice(0, length)}…` : text;
}

/** First path where two JSON values differ. */
function firstDifference(left, right, path = '$') {
  if (sameJson(left, right)) {
    return undefined;
  }
  if (Array.isArray(left) && Array.isArray(right)) {
    for (let index = 0; index < Math.max(left.length, right.length); index++) {
      const found = firstDifference(left[index], right[index], `${path}[${index}]`);
      if (found) {
        return found;
      }
    }
  } else if (left && right && typeof left === 'object' && typeof right === 'object' && !Array.isArray(left) && !Array.isArray(right)) {
    for (const key of new Set([...Object.keys(left), ...Object.keys(right)])) {
      const found = firstDifference(left[key], right[key], `${path}.${key}`);
      if (found) {
        return found;
      }
    }
  }
  return { path, left, right };
}

// ---------------------------------------------------------------------------
// Presentation patches (same contract as client/src/lib/presentation-patch.ts)
// ---------------------------------------------------------------------------

function writePath(root, path, write) {
  const [key, ...rest] = path;
  if (Array.isArray(root)) {
    if (!Number.isInteger(key) || key < 0 || key > root.length || (rest.length > 0 && key === root.length)) {
      return undefined;
    }
    const written = rest.length === 0 ? write(root[key]) : root[key] === undefined ? undefined : writePath(root[key], rest, write);
    if (written === undefined) {
      return undefined;
    }
    const next = [...root];
    next[key] = written;
    return next;
  }
  if (root && typeof root === 'object' && typeof key === 'string') {
    const child = Object.hasOwn(root, key) ? root[key] : undefined;
    const written = rest.length === 0 ? write(child) : child === undefined ? undefined : writePath(child, rest, write);
    return written === undefined ? undefined : { ...root, [key]: written };
  }
  return undefined;
}

/** Next presentation, `undefined` for native rendering, or `null` when the update does not apply. */
function nextPresentation(current, update) {
  if (update.presentation === undefined && update.ops === undefined) {
    return undefined;
  }
  let value = update.presentation ?? current;
  if (value === undefined) {
    return null;
  }
  for (const op of update.ops ?? []) {
    if (value === undefined || op.path.length === 0) {
      return null;
    }
    value =
      op.op === 'set' ? writePath(value, op.path, () => structuredClone(op.value)) : writePath(value, op.path, (leaf) => (typeof leaf === 'string' ? leaf + op.text : undefined));
  }
  return value ?? null;
}

// ---------------------------------------------------------------------------
// Transcript: a minimal client model of one session surface
// ---------------------------------------------------------------------------

class Transcript {
  constructor() {
    this.messages = [];
    this.streaming = null;
    this.cursor = undefined;
    this.pending = null;
    this.updatesApplied = 0;
    this.updatesDropped = 0;
    this.resyncs = 0;
  }

  reset(snapshot) {
    this.messages = structuredClone(snapshot.messages ?? []);
    this.streaming = snapshot.streamingMessage ? structuredClone(snapshot.streamingMessage) : null;
    if (typeof snapshot.cursor === 'number') {
      this.cursor = snapshot.cursor;
    }
    this.resyncs++;
  }

  apply(event) {
    if (typeof event.cursor === 'number') {
      this.cursor = Math.max(this.cursor ?? 0, event.cursor);
    }
    switch (event.type) {
      case 'buffered_events':
        for (const item of event.events) {
          this.apply(item);
        }
        return;
      case 'full_resync':
        this.reset(event);
        return;
      case 'full_resync_start':
        this.pending = { start: event, messages: [], json: '', jsonDone: event.totalMessages === 0, fields: {}, open: new Set() };
        if (event.hasStreamingMessage && event.streamingMessage === undefined) {
          this.pending.open.add('streamingMessage');
        }
        if (event.hasRunningToolCallIds && event.runningToolCallIds === undefined) {
          this.pending.open.add('runningToolCallIds');
        }
        this.finishResync();
        return;
      case 'full_resync_chunk':
        if (this.pending?.start.snapshotId === event.snapshotId) {
          this.pending.messages.push(...event.messages);
          this.pending.jsonDone = this.pending.messages.length === this.pending.start.totalMessages;
          this.finishResync();
        }
        return;
      case 'full_resync_json_chunk':
        if (this.pending?.start.snapshotId === event.snapshotId) {
          this.pending.json += event.data;
          if (event.final) {
            this.pending.messages = JSON.parse(this.pending.json);
            this.pending.jsonDone = true;
          }
          this.finishResync();
        }
        return;
      case 'full_resync_data_chunk':
        if (this.pending?.start.snapshotId === event.snapshotId) {
          this.pending.fields[event.field] = (this.pending.fields[event.field] ?? '') + event.data;
          if (event.final) {
            this.pending.fields[event.field] = JSON.parse(this.pending.fields[event.field]);
            this.pending.open.delete(event.field);
          }
          this.finishResync();
        }
        return;
      case 'message_start':
        this.streaming = { role: event.role, content: [] };
        if (event.customType) {
          this.streaming.customType = event.customType;
        }
        return;
      case 'message_update': {
        this.streaming ??= { role: 'assistant', content: [] };
        const content = [...this.streaming.content];
        const block = content[event.contentIndex];
        if (event.subtype === 'start' || !block) {
          content[event.contentIndex] =
            event.content.type === 'tool_call'
              ? { type: 'tool_call', toolCallId: event.toolCallId, toolName: event.toolName, text: event.content.text ?? '' }
              : { type: event.content.type, text: event.content.text ?? '' };
        } else if (event.subtype === 'delta') {
          content[event.contentIndex] = { ...block, text: (block.text ?? '') + (event.content.text ?? '') };
        }
        this.streaming = { ...this.streaming, content };
        return;
      }
      case 'message_end': {
        this.messages.push(structuredClone(event.message));
        this.streaming = null;
        const result = event.message.content.find((block) => block.type === 'tool_result');
        if (result && event.toolCallPresentation !== undefined) {
          this.applyPresentationUpdate({ toolCallId: result.toolCallId, presentation: event.toolCallPresentation ?? undefined });
        }
        return;
      }
      case 'custom_entry':
        this.messages.push(structuredClone(event.message));
        return;
      case 'presentation_update':
        if (this.applyPresentationUpdate(event)) {
          this.updatesApplied++;
        } else {
          this.updatesDropped++;
        }
        return;
      default:
        return;
    }
  }

  finishResync() {
    const pending = this.pending;
    if (!pending || !pending.jsonDone || pending.open.size > 0) {
      return;
    }
    this.pending = null;
    this.reset({
      messages: pending.messages,
      streamingMessage: pending.start.streamingMessage ?? pending.fields.streamingMessage,
      cursor: pending.start.cursor,
    });
  }

  applyPresentationUpdate(event) {
    const locate = (content) => content.findIndex((block) => block.type === 'tool_call' && block.toolCallId === event.toolCallId);
    const rewrite = (holder) => {
      const index = locate(holder.content);
      if (index < 0) {
        return null;
      }
      const block = holder.content[index];
      const presentation = nextPresentation(block.presentation, event);
      if (presentation === null) {
        return false;
      }
      const { presentation: _previous, ...rest } = block;
      const content = [...holder.content];
      content[index] = presentation === undefined ? rest : { ...rest, presentation };
      return { ...holder, content };
    };
    if (this.streaming) {
      const next = rewrite(this.streaming);
      if (next) {
        this.streaming = next;
        return true;
      }
      if (next === false) {
        return false;
      }
    }
    for (let index = this.messages.length - 1; index >= 0; index--) {
      if (this.messages[index].role !== 'assistant') {
        continue;
      }
      const next = rewrite(this.messages[index]);
      if (next) {
        this.messages[index] = next;
        return true;
      }
      if (next === false) {
        return false;
      }
    }
    return false;
  }

  /** Every tool call and every `subagents` row, with the card each carries. */
  cards() {
    const rows = [...this.messages, ...(this.streaming ? [this.streaming] : [])];
    const out = [];
    let customIndex = 0;
    for (const message of rows) {
      if (message.role === 'custom' && message.customType === 'subagents') {
        out.push({ key: `subagents#${customIndex++}`, cards: message.presentations ?? null });
      } else if (message.role === 'assistant') {
        for (const block of message.content ?? []) {
          if (block.type === 'tool_call') {
            out.push({ key: `${block.toolName}:${block.toolCallId}`, card: block.presentation ?? null });
          }
        }
      }
    }
    return out;
  }
}

function allCards(entries) {
  return entries.flatMap((entry) => (entry.card ? [entry.card] : (entry.cards ?? [])));
}

// ---------------------------------------------------------------------------
// WebSocket client
// ---------------------------------------------------------------------------

let nextCommandId = 0;

class Client {
  constructor(port, clientId) {
    this.port = port;
    this.clientId = clientId;
    this.pending = new Map();
    this.sessions = new Map();
    this.views = new Map();
    this.topology = new Map();
    this.boards = new Map();
    this.posts = new Map();
    this.running = new Map();
    this.restores = [];
    this.lastEventAt = Date.now();
    this.ws = null;
  }

  async open() {
    const ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws?clientId=${encodeURIComponent(this.clientId)}`);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error(`WebSocket ${this.clientId} failed to open`)), { once: true });
    });
    ws.addEventListener('message', (event) => this.receive(String(event.data)));
    ws.addEventListener('close', () => {
      for (const [, settle] of this.pending) {
        settle({ success: false, error: 'socket closed' });
      }
      this.pending.clear();
    });
    this.ws = ws;
    return this;
  }

  async close() {
    const ws = this.ws;
    this.ws = null;
    if (!ws || ws.readyState === WebSocket.CLOSED) {
      return;
    }
    const closed = new Promise((resolve) => {
      ws.addEventListener('close', resolve, { once: true });
    });
    ws.close();
    await Promise.race([closed, sleep(2000)]);
  }

  send(command) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error(`${this.clientId} is not connected`));
    }
    const id = `smoke-${++nextCommandId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`no response to ${command.type} within ${WAIT_MS} ms`));
      }, WAIT_MS);
      this.pending.set(id, (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      this.ws.send(JSON.stringify({ ...command, id }));
    });
  }

  async request(command) {
    const response = await this.send(command);
    if (!response.success) {
      throw new Error(`${command.type} failed: ${response.error ?? JSON.stringify(response)}`);
    }
    return response.data;
  }

  receive(raw) {
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      return;
    }
    if (message.type === 'response' || (message.id !== undefined && message.success !== undefined)) {
      const settle = this.pending.get(message.id);
      if (settle) {
        this.pending.delete(message.id);
        settle(message);
      }
      return;
    }
    this.lastEventAt = Date.now();
    this.dispatch(message);
  }

  transcript(sessionId) {
    let transcript = this.sessions.get(sessionId);
    if (!transcript) {
      transcript = new Transcript();
      this.sessions.set(sessionId, transcript);
    }
    return transcript;
  }

  view(sessionId, path) {
    const key = `${sessionId}|${path.join('/')}`;
    let transcript = this.views.get(key);
    if (!transcript) {
      transcript = new Transcript();
      this.views.set(key, transcript);
    }
    return transcript;
  }

  nodes(sessionId) {
    let nodes = this.topology.get(sessionId);
    if (!nodes) {
      nodes = new Map();
      this.topology.set(sessionId, nodes);
    }
    return nodes;
  }

  node(sessionId, id) {
    return this.nodes(sessionId).get(id);
  }

  dispatch(event) {
    switch (event.type) {
      case 'event_batch':
        for (const item of event.events) {
          this.dispatch(item);
        }
        return;
      case 'buffered_events':
        for (const item of event.events) {
          this.dispatch({ sessionId: event.sessionId, ...item });
        }
        return;
      case 'session_restore':
        this.restores.push(event);
        return;
      case 'subagent_boards':
        this.boards.set(event.sessionId, event.boards);
        return;
      case 'subagent_board_post': {
        const posts = this.posts.get(event.sessionId) ?? [];
        posts.push(event.post);
        this.posts.set(event.sessionId, posts);
        this.transcript(event.sessionId).apply(event);
        return;
      }
      case 'subagent_snapshot': {
        const nodes = this.nodes(event.sessionId);
        nodes.clear();
        for (const node of event.nodes ?? event.snapshot?.nodes ?? []) {
          nodes.set(node.path.join('/'), node);
        }
        return;
      }
      case 'subagent_event': {
        this.transcript(event.sessionId).apply({ type: 'subagent_event', cursor: event.cursor });
        const nodes = this.nodes(event.sessionId);
        if (event.kind === 'node_added' || event.kind === 'node_updated') {
          nodes.set(event.node.path.join('/'), event.node);
        } else if (event.kind === 'node_removed') {
          nodes.delete(event.node.path.join('/'));
        }
        return;
      }
      case 'subagent_view_snapshot':
        this.view(event.sessionId, event.path).reset(event);
        return;
      case 'subagent_view_event':
        this.view(event.sessionId, event.path).apply(event.event);
        return;
      case 'agent_start':
        this.running.set(event.sessionId, true);
        this.transcript(event.sessionId).apply(event);
        return;
      case 'agent_settled':
        this.running.set(event.sessionId, false);
        this.transcript(event.sessionId).apply(event);
        return;
      default:
        if (typeof event.sessionId === 'string') {
          this.transcript(event.sessionId).apply(event);
        }
    }
  }

  async openNewSession(workspacePath) {
    const data = await this.request({ type: 'open_session', workspacePath });
    if (data.initialSnapshot) {
      this.transcript(data.sessionId).reset(data.initialSnapshot);
    }
    return data.sessionId;
  }

  /** Attach to an existing session and wait for its restore to complete. */
  async attach(sessionId, lastCursor) {
    const since = this.restores.length;
    const command = { type: 'open_session', sessionId };
    if (lastCursor !== undefined) {
      command.lastCursor = lastCursor;
    }
    const data = await this.request(command);
    await waitFor(`${this.clientId} restore of ${sessionId}`, () => this.restores.slice(since).some((event) => event.sessionId === sessionId && event.status === 'completed'));
    return data;
  }

  async openView(sessionId, path) {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const response = await this.send({ type: 'subagent_open_view', sessionId, path });
      if (response.success) {
        return response.data;
      }
      if (Date.now() > deadline || response.error !== 'subagent_view_retry') {
        throw new Error(`subagent_open_view ${path.join('/')} failed: ${response.error}`);
      }
      await sleep(200);
    }
  }
}

// ---------------------------------------------------------------------------
// Scripted model: control server and gates
// ---------------------------------------------------------------------------

class Gates {
  constructor() {
    this.gates = new Map();
  }

  get(name) {
    let gate = this.gates.get(name);
    if (!gate) {
      let arrive;
      let release;
      const arrived = new Promise((resolve) => {
        arrive = resolve;
      });
      const released = new Promise((resolve) => {
        release = resolve;
      });
      gate = { arrived, released, arrive, release, isArrived: false, isReleased: false };
      this.gates.set(name, gate);
    }
    return gate;
  }

  async pass(name) {
    const gate = this.get(name);
    gate.isArrived = true;
    gate.arrive();
    await gate.released;
  }

  arrived(name) {
    return this.get(name).isArrived;
  }

  release(name) {
    const gate = this.get(name);
    gate.isReleased = true;
    gate.release();
  }

  releaseAll() {
    for (const name of this.gates.keys()) {
      this.release(name);
    }
  }
}

const gates = new Gates();
const control = { active: 0, parked: 0, requests: 0, errors: [] };

const text = (value) => ({ blocks: [{ type: 'text', text: value }] });
const call = (name, args) => ({ blocks: [{ type: 'toolCall', name, arguments: args }] });

function textOf(message) {
  return (message.content ?? []).flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n');
}

function toolCallsOf(messages) {
  return messages.flatMap((message) => (message.role === 'assistant' ? message.content.filter((block) => block.type === 'toolCall') : []));
}

/**
 * Root scripts. `steps` are tool calls in order; `gate` holds the model reply
 * for that step until the journey releases it. After the last step the root
 * answers with `final`, then with a short acknowledgement for any later turn.
 */
const ROOT_SCRIPTS = {
  J1: {
    steps: [
      { call: () => call('subagent', { agents: [{ id: 'j1w', task: 'Wait for a question from the parent.' }] }) },
      { gate: 'J1.question', call: () => call('board_post', { message: '@j1w What is the answer?' }) },
    ],
    final: 'J1 complete.',
  },
  J2: {
    steps: [
      {
        call: () =>
          call('subagent', {
            agents: [
              { id: 'j2a', task: 'Report alpha.' },
              { id: 'j2b', task: 'Report beta.' },
            ],
          }),
      },
      { gate: 'J2.await', call: () => call('await_agents', { agents: ['j2a', 'j2b'] }) },
    ],
    final: 'J2 complete.',
  },
  J3: {
    steps: [
      {
        call: () =>
          call('subagent', {
            agents: [
              { id: 'j3a', task: 'Report one.' },
              { id: 'j3b', task: 'Report two.' },
              { id: 'j3c', task: 'Report three.' },
            ],
          }),
      },
    ],
    finalGate: 'J3.final',
    final: 'J3 delegated.',
  },
  J4: {
    steps: [
      {
        call: () =>
          call('subagent', {
            agents: [
              { id: 'j4a', task: 'Finish first.' },
              { id: 'j4b', task: 'Finish second.' },
            ],
          }),
      },
      { call: () => call('await_agents', { agents: ['j4a', 'j4b'] }) },
    ],
    final: 'J4 complete.',
  },
  J6: {
    steps: [{ call: () => call('subagent', { agents: [{ id: 'j6w', task: 'Report the result when ready.' }] }) }, { call: () => call('await_agents', { agents: ['j6w'] }) }],
    final: 'J6 complete.',
  },
};

/** Child scripts: optional gates on the task reply. */
const CHILD_SCRIPTS = {
  j1w: { output: 'j1w ready.' },
  j2a: { taskGate: 'J2.children', output: 'alpha result' },
  j2b: { taskGate: 'J2.children', output: 'beta result' },
  j3a: { taskGate: 'J3.children', output: 'one' },
  j3b: { taskGate: 'J3.children', output: 'two' },
  j3c: { taskGate: 'J3.children', output: 'three' },
  j4a: { taskGate: 'j4a.task', output: 'first done' },
  j4b: { taskGate: 'j4b.task', output: 'second done' },
  j6w: { taskGate: 'j6w.task', output: 'held result' },
};

async function rootReply(body) {
  const firstUser = body.messages.find((message) => message.role === 'user');
  const marker = firstUser ? /\[(J\d)\]/.exec(textOf(firstUser))?.[1] : undefined;
  const script = marker ? ROOT_SCRIPTS[marker] : undefined;
  if (!script) {
    return text('No journey marker.');
  }
  const done = toolCallsOf(body.messages).length;
  if (done < script.steps.length) {
    const step = script.steps[done];
    if (step.gate) {
      await parked(step.gate);
    }
    return step.call();
  }
  const answered = body.messages.some((message) => message.role === 'assistant' && textOf(message) === script.final);
  if (!answered && script.finalGate) {
    await parked(script.finalGate);
  }
  return text(answered ? `${marker} acknowledged.` : script.final);
}

async function childReply(id, body) {
  const script = CHILD_SCRIPTS[id] ?? { output: `${id} done.` };
  if (id === 'j1w') {
    const calls = toolCallsOf(body.messages);
    if (!calls.length) {
      return call('board_wait', {});
    }
    const notices = body.messages.filter((message) => message.role === 'user').map(textOf);
    const replies = calls.filter((block) => block.name === 'board_post').length;
    if (!replies && notices.some((notice) => notice.includes('<board_post board="local" from="parent"') && notice.includes('What is the answer?'))) {
      return call('board_post', { message: '@parent The answer is 42.' });
    }
    if (replies === 1 && notices.some((notice) => notice.includes('<board_post board="local" from="user"') && notice.includes('Double-check'))) {
      return call('board_post', { message: 'Checked twice.' });
    }
  }
  const replied = body.messages.some((message) => message.role === 'assistant');
  if (!replied && script.taskGate) {
    await parked(script.taskGate);
  }
  return text(script.output);
}

async function parked(name) {
  control.active--;
  control.parked++;
  try {
    await gates.pass(name);
  } finally {
    control.parked--;
    control.active++;
  }
}

/** The child id from the subagent identity block, or undefined for a root session. */
function childIdOf(body) {
  const instructions = [body.systemPrompt, ...body.messages.filter((message) => message.role === 'system').map(textOf)].join('\n');
  return /<subagent_identity>\s*<id>([^<]+)<\/id>/.exec(instructions)?.[1];
}

/** Answer one model request from the scripted session logic. */
async function handleModelRequest(request, response) {
  control.active++;
  control.requests++;
  try {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const childId = childIdOf(body);
    const reply = childId ? await childReply(childId, body) : await rootReply(body);
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(reply));
  } catch (error) {
    control.errors.push(String(error));
    response.writeHead(500);
    response.end(String(error));
  } finally {
    control.active--;
  }
}

async function startControlServer() {
  const server = createHttpServer((request, response) => {
    void handleModelRequest(request, response);
  });
  const port = await freePort();
  await new Promise((resolve) => {
    server.listen(port, '127.0.0.1', resolve);
  });
  return { server, url: `http://127.0.0.1:${port}/turn` };
}

// ---------------------------------------------------------------------------
// Sandbox and server lifecycle
// ---------------------------------------------------------------------------

async function createSandbox(subagentsExtension) {
  const home = await mkdtemp(join(tmpdir(), 'pimote-subagents-smoke-'));
  const agentDir = join(home, 'agent');
  const workspaceDir = join(home, 'project');
  const configDir = join(home, '.config', 'pimote');
  await mkdir(agentDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await gitInit(workspaceDir, 'main');
  await writeFile(
    join(agentDir, 'settings.json'),
    JSON.stringify({ defaultProvider: 'smoke-faux', defaultModel: 'scripted', extensions: [FAUX_EXTENSION, subagentsExtension] }, null, 2),
  );
  const port = await freePort();
  const configPath = join(configDir, 'config.json');
  await writeFile(configPath, JSON.stringify({ roots: [workspaceDir], port, bufferSize: 1000, updateCheck: false }, null, 2));
  return { home, agentDir, workspaceDir, configPath, port, logPath: join(home, 'pimote.log') };
}

async function bootServer(sandbox) {
  const child = startPimote({ port: sandbox.port, sandboxHome: sandbox.home, agentDir: sandbox.agentDir, configPath: sandbox.configPath, logPath: sandbox.logPath });
  await waitForListening(child, sandbox.port, sandbox.logPath);
  return child;
}

async function logTail(logPath, lines = 40) {
  try {
    return (await readFile(logPath, 'utf8')).split('\n').slice(-lines).join('\n');
  } catch {
    return '(no server log)';
  }
}

// ---------------------------------------------------------------------------
// Journey helpers
// ---------------------------------------------------------------------------

class Journey {
  constructor(name, title) {
    this.name = name;
    this.title = title;
    this.failures = [];
    this.notes = [];
  }

  check(condition, message) {
    if (!condition) {
      this.failures.push(message);
    }
    return condition;
  }

  note(message) {
    this.notes.push(message);
  }
}

/** No events on any watched client for QUIET_MS and no model request in flight. */
async function waitQuiet(clients, label) {
  await waitFor(`quiet (${label})`, () => control.active === 0 && clients.every((client) => Date.now() - client.lastEventAt >= QUIET_MS));
}

/** Root idle, every child settled, and the transport quiet. */
async function waitSettled(client, sessionId, label, others = []) {
  await waitFor(`settled (${label})`, () => {
    if (client.running.get(sessionId) || control.active > 0 || control.parked > 0) {
      return false;
    }
    return [...client.nodes(sessionId).values()].every((node) => node.state !== 'running' && node.state !== 'waiting');
  });
  await waitQuiet([client, ...others], label);
  if (client.running.get(sessionId)) {
    await waitSettled(client, sessionId, label, others);
  }
}

async function waitGate(name) {
  await waitFor(`model request at gate ${name}`, () => gates.arrived(name));
}

async function waitNodeState(client, sessionId, id, states) {
  await waitFor(`${id} in state ${states.join('|')}`, () => states.includes(client.node(sessionId, id)?.state));
}

/** Short list of card kinds and states, for the run log. */
function cardSummary(entries) {
  const cards = allCards(entries);
  return cards.length === 0 ? 'no cards' : cards.map((card) => `${card.kind}:${card.state}`).join(' ');
}

/** Compare tool rows as well as cards: board tools use native rows. */
function checkSameCards(journey, label, expected, actual, expectedName, actualName) {
  journey.note(`${label}: ${cardSummary(actual)}`);
  journey.check(actual.length > 0, `${label}: the ${actualName} holds no tool or notice rows`);
  const difference = firstDifference(expected, actual);
  journey.check(
    !difference,
    `${label}: ${expectedName} cards differ from the ${actualName} at ${difference?.path}\n      ${expectedName}: ${clip(difference?.left)}\n      ${actualName}: ${clip(difference?.right)}`,
  );
}

/** Cards from live events must equal cards from a fresh `full_resync`. */
async function compareRoot(journey, port, live, sessionId, label) {
  const fresh = await new Client(port, `smoke-fresh-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).open();
  try {
    await fresh.attach(sessionId);
    const freshCards = fresh.transcript(sessionId).cards();
    checkSameCards(journey, label, live.transcript(sessionId).cards(), freshCards, 'live', 'fresh full_resync');
    return freshCards;
  } finally {
    await fresh.close();
  }
}

/** Child view cards from live view events must equal a freshly opened view. */
async function compareView(journey, port, live, sessionId, path, label) {
  const fresh = await new Client(port, `smoke-view-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`).open();
  try {
    await fresh.attach(sessionId);
    await fresh.openView(sessionId, path);
    await sleep(QUIET_MS);
    const freshCards = fresh.view(sessionId, path).cards();
    checkSameCards(journey, label, live.view(sessionId, path).cards(), freshCards, 'live view', 'fresh view snapshot');
    return freshCards;
  } finally {
    await fresh.close();
  }
}

function cardsOfKind(entries, kind) {
  return allCards(entries).filter((card) => card.kind === kind);
}

// ---------------------------------------------------------------------------
// Journeys
// ---------------------------------------------------------------------------

async function journeyBoard(ctx, journey) {
  const live = await new Client(ctx.port, 'smoke-j1-live').open();
  ctx.clients.push(live);
  const sessionId = await live.openNewSession(ctx.workspaceDir);
  ctx.sessions.J1 = { sessionId, views: [['j1w']] };
  await live.request({ type: 'prompt', sessionId, message: '[J1] Ask a child a question on the board.' });
  await waitGate('J1.question');
  await waitNodeState(live, sessionId, 'j1w', ['waiting']);
  await live.openView(sessionId, ['j1w']);
  await waitQuiet([live], 'J1 waiting');
  const board = live.boards.get(sessionId)?.find((entry) => !entry.parentPath.length);
  if (!board || !board.members.includes('j1w')) {
    throw new Error('Expected a root board containing j1w');
  }
  const where = { sessionId, boardId: board.boardId };
  await compareRoot(journey, ctx.port, live, sessionId, 'waiting');
  await compareView(journey, ctx.port, live, sessionId, ['j1w'], 'waiting (child view)');
  gates.release('J1.question');
  await waitFor('board reply to parent', () => live.posts.get(sessionId)?.some((post) => post.author === 'j1w' && post.message.includes('42')));
  await waitSettled(live, sessionId, 'J1 settled');

  const { post } = await live.request({ type: 'subagent_board_post', ...where, message: '@j1w Double-check that.' });
  journey.check(post.author === 'user' && post.sequence === 4, 'Expected a human post after the assignment and two agent posts');
  await waitFor('woken worker confirmation', () => live.posts.get(sessionId)?.some((entry) => entry.message === 'Checked twice.'));
  await waitSettled(live, sessionId, 'J1 confirmed');
  const { posts } = await live.request({ type: 'subagent_board_read', ...where });
  journey.check(posts.length === 5 && !firstDifference(posts, live.posts.get(sessionId)), 'Board history does not match ordered live posts');
  const page = await live.request({ type: 'subagent_board_read', ...where, before: 4, limit: 2 });
  journey.check(!firstDifference(page.posts, posts.slice(1, 3)), 'History pagination did not return the two preceding posts');
  ctx.sessions.J1.posts = posts;
  const entries = live.transcript(sessionId).cards();
  journey.check(cardsOfKind(entries, 'delegation').length === 1, 'settled: expected one delegation card');
  journey.check(live.transcript(sessionId).updatesApplied > 0, 'settled: no presentation_update reached the live client');
  journey.check(live.transcript(sessionId).updatesDropped === 0, `settled: ${live.transcript(sessionId).updatesDropped} presentation_update(s) did not apply`);
  ctx.final.J1 = await compareRoot(journey, ctx.port, live, sessionId, 'settled');

  const viewEntries = live.view(sessionId, ['j1w']).cards();
  journey.check(viewEntries.filter((row) => row.key.startsWith('board_post:')).length === 2, 'Expected two board posts from j1w');
  ctx.finalViews.J1 = await compareView(journey, ctx.port, live, sessionId, ['j1w'], 'settled (child view)');
}

async function journeyAwait(ctx, journey) {
  const live = await new Client(ctx.port, 'smoke-j2-live').open();
  ctx.clients.push(live);
  const sessionId = await live.openNewSession(ctx.workspaceDir);
  ctx.sessions.J2 = { sessionId, views: [] };
  await live.request({ type: 'prompt', sessionId, message: '[J2] Delegate two reports and await them after they finish.' });

  await waitGate('J2.await');
  gates.release('J2.children');
  await waitNodeState(live, sessionId, 'j2a', ['idle']);
  await waitNodeState(live, sessionId, 'j2b', ['idle']);
  await waitQuiet([live], 'J2 children settled');
  await compareRoot(journey, ctx.port, live, sessionId, 'children settled');

  gates.release('J2.await');
  await waitSettled(live, sessionId, 'J2 settled');

  const entries = live.transcript(sessionId).cards();
  const awaited = cardsOfKind(entries, 'await');
  journey.check(awaited.length === 1, `settled: expected one await card, found ${awaited.length}`);
  journey.check(awaited[0]?.state === 'complete', `settled: await card state is ${awaited[0]?.state}, expected complete`);
  const statuses = awaited[0]?.data?.result?.statuses ?? [];
  for (const [id, output] of [
    ['j2a', 'alpha result'],
    ['j2b', 'beta result'],
  ]) {
    const status = statuses.find((item) => item.path?.at(-1) === id);
    journey.check(status?.state === 'idle', `settled: await status of ${id} is ${status?.state}, expected idle`);
    journey.check(status?.output?.includes(output), `settled: await output of ${id} is ${clip(status?.output)}`);
  }
  journey.check(
    cardsOfKind(entries, 'completion').length === 0,
    `settled: the wait consumed the settlements, but ${cardsOfKind(entries, 'completion').length} completion card(s) arrived`,
  );
  ctx.final.J2 = await compareRoot(journey, ctx.port, live, sessionId, 'settled');
}

async function journeyBatch(ctx, journey) {
  const live = await new Client(ctx.port, 'smoke-j3-live').open();
  ctx.clients.push(live);
  const sessionId = await live.openNewSession(ctx.workspaceDir);
  ctx.sessions.J3 = { sessionId, views: [] };
  await live.request({ type: 'prompt', sessionId, message: '[J3] Delegate three reports and stop.' });

  await waitGate('J3.final');
  gates.release('J3.children');
  for (const id of ['j3a', 'j3b', 'j3c']) {
    await waitNodeState(live, sessionId, id, ['idle']);
  }
  await waitQuiet([live], 'J3 children settled');
  await compareRoot(journey, ctx.port, live, sessionId, 'children settled');

  gates.release('J3.final');
  await waitSettled(live, sessionId, 'J3 settled');

  const entries = live.transcript(sessionId).cards();
  const rows = entries.filter((entry) => entry.key.startsWith('subagents#') && (entry.cards ?? []).some((card) => card.kind === 'completion'));
  const batch = rows.find((entry) => entry.cards.filter((card) => card.kind === 'completion').length === 3);
  journey.check(Boolean(batch), `settled: expected one subagents row with three completion cards, found rows with ${rows.map((entry) => entry.cards.length).join(', ') || 'none'}`);
  const paths = (batch?.cards ?? []).map((card) => card.data?.result?.path?.at(-1)).sort();
  journey.check(sameJson(paths, ['j3a', 'j3b', 'j3c']), `settled: batch covers ${clip(paths)}`);
  ctx.final.J3 = await compareRoot(journey, ctx.port, live, sessionId, 'settled');
}

/** The state an await card reports for one child id. */
function statusOf(card, id) {
  return card?.data?.result?.statuses?.find((item) => item.path?.at(-1) === id)?.state;
}

async function journeyReconnect(ctx, journey) {
  const live = await new Client(ctx.port, 'smoke-j4-live').open();
  const watcher = await new Client(ctx.port, 'smoke-j4-watch').open();
  ctx.clients.push(live, watcher);
  const sessionId = await live.openNewSession(ctx.workspaceDir);
  ctx.sessions.J4 = { sessionId, views: [] };
  await watcher.attach(sessionId);
  await live.request({ type: 'prompt', sessionId, message: '[J4] Delegate two tasks and await both.' });

  const awaitCard = (client) => cardsOfKind(client.transcript(sessionId).cards(), 'await')[0];

  await waitGate('j4a.task');
  await waitGate('j4b.task');
  await waitFor('active await card', () => awaitCard(live)?.state === 'active');
  await waitQuiet([live, watcher], 'J4 both running');
  await compareRoot(journey, ctx.port, live, sessionId, 'both running');

  await live.close();
  gates.release('j4a.task');
  await waitFor('await progress shows j4a settled', () => statusOf(awaitCard(watcher), 'j4a') === 'idle');
  await waitQuiet([watcher], 'J4 j4a settled');

  const reconnected = new Client(ctx.port, 'smoke-j4-live');
  reconnected.sessions = live.sessions;
  reconnected.topology = live.topology;
  await reconnected.open();
  ctx.clients.push(reconnected);
  const cursor = live.transcript(sessionId).cursor;
  const restore = await reconnected.attach(sessionId, cursor);
  journey.note(`reconnect from cursor ${cursor}: ${restore.restoreMode}`);
  await waitQuiet([reconnected, watcher], 'J4 reconnected');

  const progress = awaitCard(reconnected);
  journey.check(progress?.state === 'active', `reconnected: await card state is ${progress?.state}, expected active`);
  journey.check(statusOf(progress, 'j4a') === 'idle', `reconnected: j4a status is ${statusOf(progress, 'j4a')}, expected idle`);
  journey.check(statusOf(progress, 'j4b') === 'running', `reconnected: j4b status is ${statusOf(progress, 'j4b')}, expected running`);
  await compareRoot(journey, ctx.port, reconnected, sessionId, 'reconnected');
  await compareRoot(journey, ctx.port, watcher, sessionId, 'reconnected (watcher)');

  gates.release('j4b.task');
  await waitSettled(reconnected, sessionId, 'J4 settled', [watcher]);
  const done = awaitCard(reconnected);
  journey.check(done?.state === 'complete', `settled: await card state is ${done?.state}, expected complete`);
  ctx.final.J4 = await compareRoot(journey, ctx.port, reconnected, sessionId, 'settled');
  await compareRoot(journey, ctx.port, watcher, sessionId, 'settled (watcher)');
}

async function journeyHold(ctx, journey) {
  const live = await new Client(ctx.port, 'smoke-j6-live').open();
  const watcher = await new Client(ctx.port, 'smoke-j6-watch').open();
  ctx.clients.push(live, watcher);
  const sessionId = await live.openNewSession(ctx.workspaceDir);
  await watcher.attach(sessionId);
  await live.request({ type: 'prompt', sessionId, message: '[J6] Delegate one report and await it.' });

  const awaitCard = () => cardsOfKind(watcher.transcript(sessionId).cards(), 'await')[0];
  const path = ['j6w'];
  await waitGate('j6w.task');
  await waitFor('await is active', () => awaitCard()?.state === 'active');
  const node = live.node(sessionId, 'j6w');
  if (!node) {
    throw new Error('expected j6w in the live hierarchy');
  }
  const setHold = (client, held) => client.request({ type: 'subagent_set_hold', sessionId, path, incarnation: node.incarnation, held });
  await setHold(live, true);
  await live.openView(sessionId, path);
  await live.close();
  gates.release('j6w.task');

  await waitFor('held child settlement after the view disconnects', () => watcher.node(sessionId, 'j6w')?.heldSettlement === 'idle');
  await waitFor('await shows the held child', () => statusOf(awaitCard(), 'j6w') === 'held');
  journey.check(awaitCard()?.state === 'active', 'the await finished while the child remained held');
  journey.note('the child settled and the await stayed held after the viewer disconnected');

  await watcher.openView(sessionId, path);
  await setHold(watcher, false);
  await waitSettled(watcher, sessionId, 'J6 released with the child view still open');
  const settled = awaitCard()?.data?.result?.statuses?.find((item) => item.path?.at(-1) === 'j6w');
  journey.check(watcher.node(sessionId, 'j6w')?.held === false, 'the topology still reports a hold after release');
  journey.check(awaitCard()?.state === 'complete', 'the await did not complete after the hold was released');
  journey.check(settled?.state === 'idle' && settled.output === 'held result', `unexpected released settlement: ${clip(settled)}`);
  journey.check(cardsOfKind(watcher.transcript(sessionId).cards(), 'completion').length === 0, 'the released answer also arrived as a completion notice');
  await compareRoot(journey, ctx.port, watcher, sessionId, 'released');
}

async function journeyReopen(ctx, journey) {
  for (const client of ctx.clients) {
    await client.close();
  }
  ctx.clients.length = 0;
  await stopPimote(ctx.server);
  ctx.server = await bootServer(ctx.sandbox);

  const reader = await new Client(ctx.port, 'smoke-reopen').open();
  ctx.clients.push(reader);
  const reopened = Object.entries(ctx.sessions).filter(([name]) => ctx.final[name]);
  journey.check(reopened.length > 0, 'no earlier journey reached its settled point, so nothing could be reopened');
  for (const [name, { sessionId, views }] of reopened) {
    const data = await reader.attach(sessionId);
    journey.check(data.restoreMode === 'disk_full_resync', `${name}: restore mode is ${data.restoreMode}, expected disk_full_resync`);
    checkSameCards(journey, `${name} reopened`, ctx.final[name], reader.transcript(sessionId).cards(), 'settled', 'reopened session');
    const saved = ctx.sessions[name].posts;
    if (saved) {
      const { boardId } = saved[0];
      await waitFor('restored team board', () => reader.boards.get(sessionId)?.some((board) => board.boardId === boardId));
      const { posts } = await reader.request({ type: 'subagent_board_read', sessionId, boardId });
      journey.check(!firstDifference(saved, posts), 'Board history changed on restart');
    }
    for (const path of views) {
      if (!ctx.finalViews[name]) {
        continue;
      }
      await reader.openView(sessionId, path);
      await sleep(QUIET_MS);
      checkSameCards(journey, `${name} reopened view ${path.join('/')}`, ctx.finalViews[name], reader.view(sessionId, path).cards(), 'settled view', 'reopened view');
    }
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

function report(journey, error) {
  if (error) {
    journey.failures.push(error instanceof Error ? error.message : String(error));
  }
  const status = journey.failures.length === 0 ? 'PASS' : 'FAIL';
  console.log(`${status} ${journey.name} ${journey.title}`);
  for (const note of journey.notes) {
    console.log(`    · ${note}`);
  }
  for (const failure of journey.failures) {
    console.log(`    ✗ ${failure}`);
  }
  return journey.failures.length === 0;
}

async function main() {
  const { myPiPath, subagentsExtension } = checkPreconditions();
  const controlServer = await startControlServer();
  process.env.SUBAGENT_SMOKE_CONTROL_URL = controlServer.url;
  const sandbox = await createSandbox(subagentsExtension);
  const ctx = { sandbox, port: sandbox.port, workspaceDir: sandbox.workspaceDir, server: undefined, clients: [], sessions: {}, final: {}, finalViews: {} };
  console.log(`[subagents-smoke] my-pi: ${myPiPath}`);
  console.log(`[subagents-smoke] sandbox: ${sandbox.home}`);
  console.log(`[subagents-smoke] server: http://127.0.0.1:${sandbox.port}`);

  let passed = true;
  let cleaningUp = false;
  const cleanup = async () => {
    if (cleaningUp) {
      return;
    }
    cleaningUp = true;
    gates.releaseAll();
    for (const client of ctx.clients) {
      await client.close().catch(() => {});
    }
    await stopPimote(ctx.server).catch(() => {});
    await new Promise((resolve) => {
      controlServer.server.close(resolve);
    });
    controlServer.server.closeAllConnections?.();
    if (process.env.KEEP_SANDBOX === '1') {
      console.log(`[subagents-smoke] kept sandbox ${sandbox.home}`);
    } else {
      await rm(sandbox.home, { recursive: true, force: true });
    }
  };
  const onSignal = () => {
    void cleanup().finally(() => process.exit(130));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    ctx.server = await bootServer(sandbox);
    const journeys = [
      ['J1', 'team board, wake on mention and human follow-up', journeyBoard],
      ['J2', 'await_agents after settlement', journeyAwait],
      ['J3', 'completion batch', journeyBatch],
      ['J4', 'reconnect during progress', journeyReconnect],
      ['J5', 'reopen saved sessions after a server restart', journeyReopen],
      ['J6', 'hold and release a settlement independently of view leases', journeyHold],
    ];
    for (const [name, title, run] of journeys) {
      const journey = new Journey(name, title);
      try {
        await run(ctx, journey);
        passed = report(journey) && passed;
      } catch (error) {
        passed = report(journey, error) && passed;
        gates.releaseAll();
        if (ctx.server?.exitCode !== null && ctx.server?.exitCode !== undefined) {
          console.log('[subagents-smoke] the server exited; skipping the remaining journeys');
          break;
        }
      }
    }
    if (control.errors.length > 0) {
      passed = false;
      console.log(`FAIL control server errors:\n    ${control.errors.join('\n    ')}`);
    }
    if (!passed) {
      console.log(`\n[subagents-smoke] server log tail (${sandbox.logPath}):\n${await logTail(sandbox.logPath)}`);
    }
  } catch (error) {
    passed = false;
    console.log(`FAIL setup: ${error instanceof Error ? error.message : String(error)}`);
    console.log(`\n[subagents-smoke] server log tail:\n${await logTail(sandbox.logPath)}`);
  } finally {
    await cleanup();
  }
  console.log(passed ? '\n[subagents-smoke] all journeys passed' : '\n[subagents-smoke] some journeys failed');
  process.exit(passed ? 0 : 1);
}

await main();
