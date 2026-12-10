#!/usr/bin/env node
import { existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';

if (process.argv.length > 2 && (process.argv[2] !== 'acp' || process.argv[3] !== '--process-per-session')) {
  process.exit(2);
}

const flags = existsSync('flags.json') ? JSON.parse(readFileSync('flags.json', 'utf8')) : {};
const sessionId = 'fixture:conversation';
const state = { authenticated: false, history: [], active: undefined, config: undefined };
const chunk = (text, sessionUpdate = 'agent_message_chunk') => ({ sessionUpdate, content: { type: 'text', text } });

function requireLogin() {
  if (flags.requireAuth && !state.authenticated) {
    throw RequestError.authRequired();
  }
}

function sendUpdate(client, update, id = sessionId) {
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
  })
  .onRequest('initialize', ({ params }) => {
    writeFileSync('pid', String(process.pid));
    return flags.stall
      ? new Promise(() => {})
      : {
          protocolVersion: flags.version ?? params.protocolVersion,
          agentCapabilities: {
            loadSession: !flags.noLoad,
            mcpCapabilities: { http: !flags.noHttp },
            promptCapabilities: flags.promptCapabilities,
          },
          authMethods: flags.noAuthMethod ? [] : [{ id: 'gemini-api-key', name: 'Gemini API key' }],
        };
  })
  .onRequest('authenticate', ({ params }) => {
    state.authenticated = params.methodId === 'gemini-api-key' && Boolean(process.env.GEMINI_API_KEY);
    return {};
  })
  .onRequest('session/new', async ({ params, client }) => {
    requireLogin();
    writeFileSync('created', sessionId);
    state.config = params;
    await sendUpdates(client, 'available_commands_update', flags.newCommandUpdates);
    return { sessionId: flags.invalidId ? ' ' : sessionId, configOptions: flags.newConfigOptions, models: flags.legacyModels };
  })
  .onRequest('session/load', async ({ params, client }) => {
    requireLogin();
    if (flags.failLoad || params.sessionId !== sessionId || !existsSync('history.json')) {
      throw RequestError.invalidParams('Unknown conversation');
    }
    state.history = JSON.parse(readFileSync('history.json', 'utf8'));
    state.config = params;
    for (const text of state.history) {
      await sendUpdate(client, chunk(text, 'user_message_chunk'));
      await sendUpdate(client, chunk(text));
    }
    await sendUpdates(client, 'available_commands_update', flags.loadCommandUpdates);
    return flags.wrongLoadId ? { sessionId: 'different' } : { configOptions: flags.loadConfigOptions };
  })
  .onRequest('session/set_config_option', ({ params }) => {
    const { configId, value, configOptions } = flags.configChange ?? {};
    if (params.sessionId !== sessionId || params.configId !== configId || params.value !== value) {
      throw RequestError.invalidParams('Unexpected configuration selection');
    }
    if (!configOptions) {
      throw RequestError.invalidParams('Configuration selection rejected');
    }
    return { configOptions };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    if (params.sessionId !== sessionId) {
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
      await pending.promise;
      return { stopReason: 'cancelled' };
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
        sessionId: text === 'permission other-session' ? 'another' : sessionId,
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
    } else if (text === 'prompt content') {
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
      await sendUpdate(client, chunk('Done'));
    } else if (text === 'recall') {
      await sendUpdate(client, chunk(state.history.join(' ')));
    } else {
      state.history.push(text);
      writeFileSync('history.json', JSON.stringify(state.history));
      await sendUpdate(client, chunk(text));
    }
    return { stopReason: 'end_turn' };
  })
  .onNotification('session/cancel', ({ params }) => {
    if (params.sessionId === sessionId) {
      state.active?.resolve();
    }
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
