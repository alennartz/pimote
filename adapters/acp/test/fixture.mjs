#!/usr/bin/env node
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk/unstable';

if (process.argv.length > 2 && (process.argv[2] !== 'acp' || process.argv[3] !== '--process-per-session')) {
  process.exit(2);
}

const flags = existsSync('flags.json') ? JSON.parse(readFileSync('flags.json', 'utf8')) : {};
const sourceId = 'fixture:conversation';
const forkId = 'fixture:fork/opaque';
const state = { sessionId: sourceId, authenticated: false, history: [], active: undefined, config: undefined };
const chunk = (text, sessionUpdate = 'agent_message_chunk') => ({ sessionUpdate, content: { type: 'text', text } });
const histories = new Map([
  [sourceId, 'history.json'],
  [forkId, 'fork-history.json'],
]);

function requireLogin() {
  if (flags.requireAuth && !state.authenticated) {
    throw RequestError.authRequired();
  }
}

function sendUpdate(client, update, id = state.sessionId) {
  return client.notify('session/update', { sessionId: id, update });
}

async function sendUpdates(client, sessionUpdate, updates = []) {
  for (const { target, ...update } of updates) {
    await sendUpdate(client, { ...update, sessionUpdate }, target);
  }
}

function sendUpdatesOnSignal(client, filename, sessionUpdate, updates) {
  if (!updates) {
    return;
  }
  const watcher = watch('.', (_, file) => {
    if (file !== filename) {
      return;
    }
    watcher.close();
    void sendUpdates(client, sessionUpdate, updates).catch((/** @type {unknown} */ error) => {
      console.error(error);
      process.exitCode = 1;
    });
  });
}

agent()
  .onConnect(({ client }) => {
    sendUpdatesOnSignal(client, 'publish-config-update', 'config_option_update', flags.idleConfigUpdates);
    sendUpdatesOnSignal(client, 'publish-commands-update', 'available_commands_update', flags.idleCommandUpdates);
    sendUpdatesOnSignal(client, 'publish-title-update', 'session_info_update', flags.idleTitleUpdates);
  })
  .onRequest('initialize', ({ params }) => {
    writeFileSync('pid', String(process.pid));
    if (flags.stall) {
      return new Promise(() => {});
    }
    const sessionCapabilities = { fork: flags.forkCapability };
    if (flags.systemPromptCapability) {
      sessionCapabilities.systemPrompt = flags.systemPromptCapability;
    }
    if (flags.resumeCapability) {
      sessionCapabilities.resume = flags.resumeCapability;
    }
    if (flags.closeCapability) {
      sessionCapabilities.close = flags.closeCapability;
    }
    writeFileSync('init-client-capabilities.json', JSON.stringify(params.clientCapabilities ?? {}));
    const agentCapabilities = {
      loadSession: !flags.noLoad,
      mcpCapabilities: { http: !flags.noHttp },
      promptCapabilities: flags.promptCapabilities,
      sessionCapabilities,
    };
    if (flags.agentMeta) {
      agentCapabilities._meta = flags.agentMeta;
    }
    return {
      protocolVersion: flags.version ?? params.protocolVersion,
      agentCapabilities,
      authMethods: flags.noAuthMethod ? [] : [{ id: 'gemini-api-key', name: 'Gemini API key' }],
    };
  })
  .onRequest('authenticate', ({ params }) => {
    state.authenticated = params.methodId === 'gemini-api-key' && Boolean(process.env.GEMINI_API_KEY);
    return {};
  })
  .onRequest('session/new', async ({ params, client }) => {
    requireLogin();
    writeFileSync('created', sourceId);
    writeFileSync(
      'session-new.json',
      JSON.stringify({
        systemPrompt: params.systemPrompt ?? null,
        _meta: params._meta ?? null,
        env: {
          AGENT_BROWSER_NAMESPACE: process.env.AGENT_BROWSER_NAMESPACE ?? null,
          AGENT_BROWSER_SESSION: process.env.AGENT_BROWSER_SESSION ?? null,
          UNSAFE_VAR: process.env.UNSAFE_VAR ?? null,
        },
      }),
    );
    state.config = params;
    await sendUpdates(client, 'available_commands_update', flags.newCommandUpdates);
    await sendUpdates(client, 'session_info_update', flags.newTitleUpdates);
    return { sessionId: flags.invalidId ? ' ' : sourceId, configOptions: flags.newConfigOptions, models: flags.legacyModels };
  })
  .onRequest('session/load', async ({ params, client }) => {
    requireLogin();
    const historyFile = histories.get(params.sessionId);
    if (flags.failLoad || !historyFile || !existsSync(historyFile)) {
      throw RequestError.invalidParams('Unknown conversation');
    }
    state.sessionId = params.sessionId;
    state.history = JSON.parse(readFileSync(historyFile, 'utf8'));
    state.config = params;
    for (const text of state.history) {
      await sendUpdate(client, chunk(text, 'user_message_chunk'));
      await sendUpdate(client, chunk(text));
    }
    await sendUpdates(client, 'available_commands_update', flags.loadCommandUpdates);
    await sendUpdates(client, 'session_info_update', flags.loadTitleUpdates);
    return flags.wrongLoadId ? { sessionId: 'different' } : { configOptions: flags.loadConfigOptions };
  })
  .onRequest('session/resume', async ({ params, client }) => {
    requireLogin();
    const historyFile = histories.get(params.sessionId);
    if (flags.failLoad || !historyFile || !existsSync(historyFile)) {
      throw RequestError.invalidParams('Unknown conversation');
    }
    writeFileSync('resumed', params.sessionId);
    state.sessionId = params.sessionId;
    state.history = JSON.parse(readFileSync(historyFile, 'utf8'));
    state.config = params;
    await sendUpdates(client, 'available_commands_update', flags.loadCommandUpdates);
    await sendUpdates(client, 'session_info_update', flags.loadTitleUpdates);
    return { sessionId: params.sessionId, configOptions: flags.loadConfigOptions };
  })
  .onRequest('session/close', async ({ params }) => {
    writeFileSync('closed', params.sessionId);
    return {};
  })
  .onRequest('session/fork', async ({ params, client }) => {
    requireLogin();
    if (params.sessionId !== state.sessionId || params.cwd !== state.config.cwd || params.mcpServers?.length !== 0 || 'cursorId' in params || state.active) {
      throw RequestError.invalidParams('Expected a whole fork of the idle conversation without MCP servers');
    }
    if (flags.stallFork) {
      return new Promise(() => {});
    }
    if (Object.hasOwn(flags, 'forkResponse')) {
      return flags.forkResponse;
    }
    writeFileSync('fork-meta.json', JSON.stringify(params._meta ?? null));
    writeFileSync(histories.get(forkId), JSON.stringify(state.history));
    await sendUpdate(client, chunk('fork replay'), forkId);
    await sendUpdate(client, { sessionUpdate: 'usage_update', used: 1, size: 100 }, forkId);
    await sendUpdate(client, { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'fork-only', description: 'Fork only' }] }, forkId);
    return { sessionId: forkId };
  })
  .onRequest('session/set_config_option', ({ params }) => {
    const { configId, value, configOptions } = flags.configChange ?? {};
    if (params.sessionId !== state.sessionId || params.configId !== configId || params.value !== value) {
      throw RequestError.invalidParams('Unexpected configuration selection');
    }
    if (!configOptions) {
      throw RequestError.invalidParams('Configuration selection rejected');
    }
    return { configOptions };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    if (params.sessionId !== state.sessionId) {
      throw RequestError.invalidParams();
    }
    const text = params.prompt[0].text;
    if (text === 'exit') {
      process.exit(1);
    }
    if (text === 'hold') {
      const pending = Promise.withResolvers();
      state.active = pending;
      await sendUpdate(client, chunk('waiting'));
      const outcome = await pending.promise;
      state.active = undefined;
      if (outcome === 'steered') {
        return { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
      }
      return { stopReason: 'cancelled' };
    }
    if (state.active && text === 'reject steer') {
      throw RequestError.invalidParams('Overlapping prompt rejected');
    }
    if (state.active && text === 'hold steer') {
      await sendUpdate(client, chunk('steer pending'));
      await state.active.promise;
      return { stopReason: 'cancelled' };
    }
    if (text.startsWith('steer:')) {
      if (state.active) {
        state.active.resolve('steered');
      }
      await sendUpdate(client, { ...chunk(text.slice('steer:'.length)), messageId: 'step-steered' });
      return { stopReason: 'end_turn', usage: { inputTokens: 20, outputTokens: 8, totalTokens: 28 } };
    }
    if (text === 'elicit') {
      const result = await client.request('elicitation/create', {
        sessionId: state.sessionId,
        mode: 'form',
        message: 'Choose options',
        requestedSchema: {
          type: 'object',
          required: ['color', 'confirm'],
          properties: {
            color: {
              type: 'string',
              title: 'Favorite color',
              oneOf: [
                { const: 'cobalt', title: 'Cobalt', description: 'Deep blue' },
                { const: 'amber', title: 'Amber' },
              ],
            },
            tags: {
              type: 'array',
              title: 'Tags',
              items: { type: 'string', enum: ['fast', 'safe'] },
            },
            confirm: { type: 'boolean', title: 'Proceed?' },
          },
        },
      });
      await sendUpdate(client, chunk(JSON.stringify(result)));
      return { stopReason: 'end_turn' };
    }
    if (text.startsWith('permission')) {
      if (process.argv.includes('--dangerously-skip-permissions')) {
        await sendUpdate(client, chunk('auto-approved'));
        return { stopReason: 'end_turn' };
      }
      const options = [
        { kind: 'allow_always', optionId: 'persistent-allow', name: 'Always allow' },
        { kind: 'reject_always', optionId: 'persistent-reject', name: 'Always deny' },
      ];
      if (text !== 'permission persistent-only') {
        options.push({ kind: 'allow_once', optionId: 'once', name: 'Allow once' });
      }
      if (text !== 'permission no-reject' && text !== 'permission persistent-only') {
        options.push({ kind: 'reject_once', optionId: 'deny', name: 'Deny once' });
      }
      const { outcome } = await client.request('session/request_permission', {
        sessionId: text === 'permission other-session' ? 'another' : state.sessionId,
        toolCall: text === 'permission no-details' ? { toolCallId: 'edit' } : { toolCallId: 'edit', title: 'Edit guide', rawInput: { file: 'guide.md' } },
        options,
      });
      await sendUpdate(client, chunk(outcome.optionId ?? outcome.outcome));
      if (text === 'permission wait-cancel') {
        return { stopReason: 'cancelled' };
      }
    } else if (text === 'context usage') {
      for (const { target, ...usage } of flags.usageUpdates ?? []) {
        await sendUpdate(client, { sessionUpdate: 'usage_update', ...usage }, target);
      }
    } else if (text === 'prompt content' || flags.echoPromptContent) {
      await sendUpdate(client, chunk(JSON.stringify(params.prompt)));
    } else if (text === 'config') {
      await sendUpdate(client, chunk(JSON.stringify(state.config)));
    } else if (text === 'write') {
      await sendUpdate(client, chunk('other session'), 'another');
      await sendUpdate(client, chunk('reasoning', 'agent_thought_chunk'));
      await sendUpdate(client, {
        sessionUpdate: 'tool_call',
        toolCallId: 'edit',
        title: 'Edit guide',
        status: 'in_progress',
      });
      await sendUpdate(client, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'edit',
        status: 'completed',
        content: [
          { type: 'diff', path: join(process.cwd(), 'guide.md'), newText: 'Welcome' },
          { type: 'content', content: { type: 'text', text: 'Wrote one file' } },
        ],
      });
      await sendUpdate(client, { ...chunk('Done'), messageId: 'step-done' });
    } else if (text === 'raw-tool') {
      await sendUpdate(client, {
        sessionUpdate: 'tool_call',
        toolCallId: 'steps-1',
        title: '',
        name: 'update_steps',
        status: 'in_progress',
        rawInput: { steps: [{ title: 'Check', status: 'in_progress' }] },
      });
      await sendUpdate(client, {
        sessionUpdate: 'tool_call_update',
        toolCallId: 'steps-1',
        status: 'completed',
        rawOutput: { ok: true, count: 1 },
      });
      await sendUpdate(client, chunk('Updated'));
    } else if (text === 'recall') {
      await sendUpdate(client, chunk(state.history.join(' ')));
    } else if (text.startsWith('/compact')) {
      writeFileSync('compact-command.txt', text);
      if (flags.compactMode === 'structured') {
        await sendUpdate(client, { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'in_progress' });
        await sendUpdate(client, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'Part 1. ' } });
        await sendUpdate(client, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c1', content: { type: 'text', text: 'Part 2.' } });
        await sendUpdate(client, { sessionUpdate: 'compaction_update', compactionId: 'c1', status: 'completed' });
      } else if (flags.compactMode === 'replace') {
        await sendUpdate(client, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'c2', content: { type: 'text', text: 'Draft' } });
        await sendUpdate(client, {
          sessionUpdate: 'compaction_update',
          compactionId: 'c2',
          status: 'completed',
          summary: [{ type: 'text', text: 'Final summary' }],
        });
      } else if (flags.compactMode === 'failed') {
        await sendUpdate(client, { sessionUpdate: 'compaction_update', compactionId: 'c3', status: 'failed', error: 'Nothing to compact' });
      } else {
        await sendUpdate(client, chunk('Fallback compact summary'));
      }
    } else if (text === 'auto-compact') {
      await sendUpdate(client, { sessionUpdate: 'compaction_summary_chunk', compactionId: 'auto-1', content: { type: 'text', text: 'Auto summary' } });
      await sendUpdate(client, { sessionUpdate: 'compaction_update', compactionId: 'auto-1', status: 'completed' });
      await sendUpdate(client, chunk('After compact'));
    } else {
      state.history.push(text);
      writeFileSync(histories.get(state.sessionId), JSON.stringify(state.history));
      await sendUpdate(client, chunk(text));
    }
    return { stopReason: flags.promptStopReason?.[text] ?? 'end_turn', usage: flags.promptUsage?.[text] };
  })
  .onNotification('session/cancel', ({ params }) => {
    if (params.sessionId === state.sessionId) {
      state.active?.resolve();
    }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
