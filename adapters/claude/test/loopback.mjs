import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { networkInterfaces } from 'node:os';
import { resolve } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';

let probe;

// Run the actual SDK and its CLI with neither a route off loopback nor access to the host's HOME.
export function isolatedTest(name, run) {
  if (process.argv[2] === '--isolated') {
    if (process.argv[3] === name) {
      void test(name, async (t) => {
        assert.equal(import.meta.dirname, '/adapter/test');
        assert.ok(
          Object.values(networkInterfaces())
            .flat()
            .every((address) => address.internal),
        );
        await run(t);
      });
    }
    return;
  }

  void test(name, (t) => {
    const adapter = resolve(import.meta.dirname, '..');
    const args = [
      ['--unshare-net', '--unshare-pid', '--die-with-parent', '--clearenv'],
      ['--ro-bind', '/usr', '/usr'],
      ['--symlink', 'usr/bin', '/bin'],
      ['--symlink', 'usr/lib', '/lib'],
      ['--symlink', 'usr/lib64', '/lib64'],
      ['--ro-bind', process.execPath, '/opt/node'],
      ['--ro-bind', adapter, '/adapter'],
      ['--proc', '/proc', '--dev', '/dev', '--tmpfs', '/tmp'],
      ['--dir', '/tmp/home', '--chdir', '/adapter'],
      ['--setenv', 'HOME', '/tmp/home', '--setenv', 'PATH', '/opt:/usr/bin'],
      ['--', '/opt/node'],
    ].flat();
    const sandbox = (...argv) => spawnSync('bwrap', [...args, ...argv], { encoding: 'utf8', timeout: 60_000 });
    probe ??= sandbox('--version');
    if (
      ['ENOENT', 'EACCES', 'EPERM'].includes(probe.error?.code) ||
      /^bwrap: .*(?:not permitted|not allowed|permission denied|does not allow|not supported)/im.test(probe.stderr)
    ) {
      return t.skip('Requires bubblewrap with permitted user and network namespaces for an offline Claude CLI');
    }
    assert.ifError(probe.error);
    assert.equal(probe.status, 0, probe.stderr);
    const result = sandbox('/adapter/test/loopback.test.mjs', '--isolated', name);
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  });
}

export const apiKey = 'sk-ant-test';
const grant = 'Bearer loopback-session-grant';

function sendJson(res, value) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(value));
}

async function mcp(res, { id, method, params }, calls, onMcpCall) {
  const reply = (result) => sendJson(res, { jsonrpc: '2.0', id, result });
  if (id === undefined) {
    return res.writeHead(202).end();
  }
  switch (method) {
    case 'initialize':
      return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'pimote', version: '1' } });
    case 'tools/list':
      return reply({
        tools: [
          {
            name: 'pimote_send_file',
            description: 'Send a file',
            inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
          },
        ],
      });
    case 'tools/call':
      calls.push(params);
      if (onMcpCall) {
        await onMcpCall(params);
      }
      return reply({ content: [{ type: 'text', text: 'Delivery confirmed' }] });
    default:
      return sendJson(res, { jsonrpc: '2.0', id, error: { code: -32_601, message: 'Method not found' } });
  }
}

function stream(res, model, id, reply) {
  const send = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  const usage = { input_tokens: 31, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  send('message_start', {
    message: {
      id: `msg_${id}`,
      model,
      role: 'assistant',
      type: 'message',
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage,
    },
  });
  if (reply.name) {
    send('content_block_start', { index: 0, content_block: { type: 'tool_use', id: `toolu_${id}`, name: reply.name, input: {} } });
    send('content_block_delta', { index: 0, delta: { type: 'input_json_delta', partial_json: JSON.stringify(reply.input) } });
  } else {
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: reply.text } });
    if (reply.hold === true) {
      return;
    }
    if (reply.hold) {
      void reply.hold.then(() => {
        if (res.writableEnded) {
          return;
        }
        send('content_block_stop', { index: 0 });
        send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } });
        send('message_stop');
        res.end();
      });
      return;
    }
  }
  send('content_block_stop', { index: 0 });
  send('message_delta', { delta: { stop_reason: reply.name ? 'tool_use' : 'end_turn', stop_sequence: null }, usage: { output_tokens: 7 } });
  send('message_stop');
  res.end();
}

/** Reply to a streaming Messages request with { text, hold? } or { name, input } for a tool call. */
export async function loopbackApi(t, respond, { onMcpCall } = {}) {
  const requests = [];
  const calls = [];
  const errors = [];
  async function handle(req, res) {
    try {
      const path = req.url.split('?')[0];
      if (req.method !== 'POST') {
        return res.writeHead(405).end();
      }
      const body = await json(req);
      if (path === '/mcp') {
        assert.equal(req.headers.authorization, grant);
        return await mcp(res, body, calls, onMcpCall);
      }
      if (path === '/v1/messages/count_tokens') {
        return sendJson(res, { input_tokens: 31 });
      }
      if (path !== '/v1/messages') {
        return res.writeHead(404).end();
      }
      assert.equal(req.headers['x-api-key'], apiKey);
      assert.ok(!JSON.stringify(body).includes(grant));
      if (!body.stream) {
        return sendJson(res, {
          id: 'msg_background',
          type: 'message',
          model: body.model,
          role: 'assistant',
          content: [{ type: 'text', text: 'OK' }],
          stop_reason: 'end_turn',
          stop_sequence: null,
          usage: { input_tokens: 1, output_tokens: 1 },
        });
      }
      requests.push(body);
      stream(res, body.model, requests.length, respond(body, requests.length));
    } catch (error) {
      errors.push(error);
      if (!res.headersSent) {
        res.writeHead(400);
      }
      res.end();
    }
  }
  const server = createServer((req, res) => {
    void handle(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
    if (errors.length) {
      throw errors[0];
    }
  });
  const url = `http://127.0.0.1:${server.address().port}`;
  return { url, requests, calls, mcpServer: { name: 'pimote', url: `${url}/mcp`, headers: [{ name: 'Authorization', value: grant }] } };
}
