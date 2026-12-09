#!/usr/bin/env node
import { existsSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { agent, ndJsonStream, RequestError } from '@agentclientprotocol/sdk';

if (process.argv[2] !== 'acp') {
  process.exit(2);
}
const sessionId = 'fixture-session';
let login = false;
let config;
const history = [];
const chunk = (text, type = 'agent_message_chunk') => ({ sessionUpdate: type, content: { type: 'text', text } });
agent()
  .onRequest('initialize', async ({ params }) => {
    writeFileSync('pid', String(process.pid));
    if (existsSync('stall')) {
      await new Promise(() => {});
    }
    return {
      protocolVersion: params.protocolVersion,
      agentCapabilities: { mcpCapabilities: { http: !existsSync('no-http') } },
      authMethods: [{ id: 'gemini-api-key', name: 'Gemini API key' }],
    };
  })
  .onRequest('authenticate', ({ params }) => {
    login = params.methodId === 'gemini-api-key';
    return {};
  })
  .onRequest('session/new', ({ params }) => {
    if (existsSync('auth') && !login) {
      throw RequestError.authRequired();
    }
    config = params;
    return { sessionId };
  })
  .onRequest('session/prompt', async ({ params, client }) => {
    if (params.sessionId !== sessionId) {
      throw RequestError.invalidParams();
    }
    const notify = (update, id = sessionId) => client.notify('session/update', { sessionId: id, update });
    const text = params.prompt[0].text;
    if (text.startsWith('permission')) {
      const options = [{ kind: 'allow_always', optionId: 'forever', name: 'Always allow' }];
      if (text !== 'permission forever-only') {
        options.push({ kind: 'allow_once', optionId: 'once', name: 'Allow once' });
      }
      const { outcome } = await client.request('session/request_permission', {
        sessionId: text === 'permission other-session' ? 'other-session' : sessionId,
        toolCall: { toolCallId: 'tool-1', title: 'Read a guide', rawInput: { path: 'sessions.md' } },
        options,
      });
      await notify(chunk(outcome.optionId ?? outcome.outcome));
    } else if (text === 'wait') {
      await notify(chunk('waiting'));
      await new Promise(() => {});
    } else if (text === 'exit') {
      process.exit(1);
    } else if (text === 'config') {
      await notify(chunk(JSON.stringify(config)));
    } else {
      history.push(text);
      await notify(chunk('another session', 'agent_message_chunk'), 'other-session');
      await notify(chunk('private reasoning', 'agent_thought_chunk'));
      await notify({ sessionUpdate: 'tool_call', toolCallId: 'tool-1', title: 'List guides', status: 'completed', rawOutput: 'not displayed' });
      await notify(chunk(history.join(' ')));
      await notify(chunk('!'));
    }
    return { stopReason: 'end_turn' };
  })
  .connect(ndJsonStream(Writable.toWeb(process.stdout), Readable.toWeb(process.stdin)));
