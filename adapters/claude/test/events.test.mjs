import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { ClaudeTurn } from '../dist/events.js';

function conversation() {
  const events = [];
  const turn = new ClaudeTurn((event) => events.push(event));
  const session_id = randomUUID();
  const send = (message) => turn.receive({ session_id, uuid: randomUUID(), parent_tool_use_id: null, ...message });
  return {
    events,
    send,
    stream: (event) => send({ type: 'stream_event', event }),
    assistant: (id, content, fields) => send({ type: 'assistant', message: { id, role: 'assistant', content, stop_reason: null }, ...fields }),
    toolResult: (id, result, is_error = false, fields) =>
      send({
        type: 'user',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'private tool result', is_error }] },
        tool_use_result: result,
        ...fields,
      }),
    finish: (fields) =>
      turn.finish({
        type: 'result',
        session_id,
        uuid: randomUUID(),
        subtype: 'success',
        is_error: false,
        result: '',
        stop_reason: 'end_turn',
        usage: { input_tokens: 11, output_tokens: 7, cache_read_input_tokens: 30, cache_creation_input_tokens: 4 },
        total_cost_usd: 0.54,
        modelUsage: { sonnet: { inputTokens: 2500, outputTokens: 400, costUSD: 0.38 }, haiku: { inputTokens: 200, outputTokens: 90, costUSD: 0.16 } },
        ...fields,
      }),
    text: () => events.flatMap((event) => (event.type === 'text' ? [event.text] : [])).join(''),
    thinking: () => events.flatMap((event) => (event.type === 'thinking' ? [event.text] : [])).join(''),
    tools: (id) => events.filter((event) => event.type === 'tool' && event.id === id),
  };
}

const text = (text) => ({ type: 'text', text });
const tool = (id, name) => ({ type: 'tool_use', id, name, input: { detail: 'private proposed input' } });
const start = (id) => ({ type: 'message_start', message: { id, role: 'assistant', content: [] } });
const delta = (index, text) => ({ type: 'content_block_delta', index, delta: { type: 'text_delta', text } });

void test('streams live across tool rounds, pairing each completed block once whether it precedes or follows block_stop', () => {
  const turn = conversation();
  turn.stream(start('msg_a'));
  turn.stream({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } });
  turn.stream({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'summarized thought' } });
  turn.stream({ type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'private signature' } });
  turn.assistant('msg_a', [{ type: 'thinking', thinking: 'summarized thought', signature: 'private signature' }]);
  turn.stream({ type: 'content_block_stop', index: 0 });
  turn.stream({ type: 'content_block_start', index: 1, content_block: text('') });
  turn.stream(delta(1, 'I’ll '));
  assert.equal(turn.text(), 'I’ll ');
  turn.stream(delta(1, 'check.'));
  turn.assistant('msg_a', [text('I’ll check.')]);
  turn.stream({ type: 'content_block_stop', index: 1 });
  turn.stream({ type: 'content_block_start', index: 2, content_block: text(' Then ') });
  turn.stream(delta(2, 'edit'));
  turn.stream({ type: 'content_block_stop', index: 2 });
  turn.assistant('msg_a', [text(' Then edit.')]);
  const read = tool('read', 'Read');
  turn.stream({ type: 'content_block_start', index: 3, content_block: { ...read, input: {} } });
  turn.stream({ type: 'content_block_delta', index: 3, delta: { type: 'input_json_delta', partial_json: 'private input' } });
  turn.assistant('msg_a', [read]);
  turn.stream({ type: 'content_block_stop', index: 3 });
  turn.stream({ type: 'message_delta', delta: { stop_reason: 'tool_use' } });
  turn.stream({ type: 'message_stop' });
  assert.equal(turn.text(), 'I’ll check. Then edit.');
  assert.equal(turn.tools('read').length, 1);
  turn.send({ type: 'tool_progress', tool_use_id: 'read', tool_name: 'Read', elapsed_time_seconds: 3, description: 'private command' });
  assert.match(turn.tools('read').at(-1).output, /3s/);
  turn.toolResult('read', { type: 'text', file: { numLines: 8, content: 'private contents' } });
  assert.equal(turn.tools('read').at(-1).status, 'completed');
  assert.match(turn.tools('read').at(-1).output, /8/);

  turn.stream(start('msg_b'));
  for (const index of [0, 1]) {
    turn.stream({ type: 'content_block_start', index, content_block: text('') });
    turn.stream(delta(index, 'Done.'));
    turn.stream({ type: 'content_block_stop', index });
  }
  turn.stream({ type: 'message_stop' });
  turn.assistant('msg_b', [text('Done.'), text('Done.'), { type: 'redacted_thinking', data: 'private redacted' }, text(' Saved.')]);
  assert.equal(turn.finish({ result: 'Done.Done. Saved.' }), 'completed');
  assert.equal(turn.text(), 'I’ll check. Then edit.Done.Done. Saved.');
  assert.equal(turn.thinking(), 'summarized thought');
  assert.ok(turn.events.some((event) => event.type === 'fork_cursor' && event.cursor));
  assert.deepEqual(
    turn.events.filter((event) => event.type === 'turn_usage'),
    [{ type: 'turn_usage', tokens: { input: 11, output: 7, cacheRead: 30, cacheWrite: 4, total: 52 }, lifetimeCostUsd: 0.54 }],
  );
  assert.doesNotMatch(JSON.stringify(turn.events), /private|signature|redacted/);
});

void test('ignores child, replay and metadata frames; shows confirmed file changes without echoing model-facing output', () => {
  const turn = conversation();
  turn.send({ type: 'auth_status', output: ['private auth'] });
  turn.send({ type: 'system', subtype: 'init', mcp_servers: [{ name: 'private endpoint' }] });
  turn.send({ type: 'stream_event', event: delta(0, 'private child'), parent_tool_use_id: 'child' });
  turn.assistant('msg_x', [text('private child')], { agent_id: 'sidechain' });
  turn.assistant('msg_x', [tool('orphan', 'Read')], { parent_tool_use_id: 'child' });
  turn.send({ type: 'tool_progress', tool_use_id: 'child', parent_tool_use_id: 'other', tool_name: 'Read', elapsed_time_seconds: 42 });
  assert.deepEqual(turn.events, []);

  const calls = [tool('edit', 'Edit'), tool('write', 'Write'), tool('existing', 'Write'), tool('failed', 'Write'), tool('staged', 'Edit'), tool('mcp', 'mcp__private__read')];
  turn.assistant('msg_a', [text('Updating.'), ...calls]);
  turn.toolResult('edit', {}, true, { isReplay: true });
  turn.toolResult('edit', {}, true, { parent_tool_use_id: 'child' });
  turn.toolResult('edit', { filePath: 'one.md', originalFile: 'private context\nbefore', oldString: 'before', newString: 'after' });
  turn.toolResult('write', { filePath: 'two.md', type: 'create', originalFile: null, content: 'hello' });
  turn.toolResult('existing', { filePath: 'three.md', type: 'update', originalFile: 'was', content: 'now' });
  turn.toolResult('failed', { filePath: 'four.md', type: 'create', originalFile: null, content: 'private failure' }, true);
  turn.toolResult('staged', { filePath: 'five.md', oldString: 'old', newString: 'private pending', staged: true });
  turn.toolResult('mcp', { filePath: 'six.md', type: 'create', content: 'private payload', headers: { Authorization: 'private' } });
  turn.send({ type: 'tool_progress', tool_use_id: 'edit', tool_name: 'Edit', elapsed_time_seconds: 6 });
  turn.toolResult('write', {}, true);
  turn.assistant('msg_b', [text('Files ')]);
  const uuid = randomUUID();
  turn.assistant('msg_b', [text('updated.')], { uuid });
  turn.assistant('msg_b', [text('updated.')], { uuid });
  assert.equal(turn.finish({ result: 'updated.' }), 'completed');
  assert.equal(turn.text(), 'Updating.Files updated.');
  const last = (id) => turn.tools(id).at(-1);
  assert.deepEqual(last('edit').diff, [{ path: 'one.md', oldText: 'before', newText: 'after' }]);
  assert.deepEqual(last('write').diff, [{ path: 'two.md', oldText: null, newText: 'hello' }]);
  assert.deepEqual(last('existing').diff, [{ path: 'three.md', oldText: 'was', newText: 'now' }]);
  assert.equal(last('failed').status, 'failed');
  assert.equal(last('staged').diff, undefined);
  assert.equal(last('mcp').status, 'completed');
  assert.doesNotMatch(JSON.stringify(turn.events), /private|Authorization/);
});

void test('uses successful result text as a fallback without inferring absent cache or cost measurements', () => {
  const turn = conversation();
  assert.equal(turn.finish({ result: 'Only reply', usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 0 }, total_cost_usd: undefined }), 'completed');
  assert.deepEqual(turn.events, [text('Only reply'), { type: 'turn_usage', tokens: { input: 1, output: 2, total: 3, cacheRead: 0 } }]);
});

void test('reports typed stops and API failures without disclosing synthetic assistant or result errors', () => {
  for (const [result, error, expected] of [
    [{ subtype: 'error_during_execution' }, undefined, 'failed'],
    [{ subtype: 'error_max_turns' }, undefined, { failure: 'request_limit' }],
    [{ subtype: 'error_max_budget_usd' }, undefined, { failure: 'request_limit' }],
    [{ stop_reason: 'max_tokens' }, undefined, { failure: 'token_limit' }],
    [{ stop_reason: 'refusal' }, undefined, { failure: 'refused' }],
    [{ terminal_reason: 'prompt_too_long' }, undefined, { failure: 'token_limit' }],
    [{ terminal_reason: 'aborted_tools' }, undefined, 'cancelled'],
    [{ is_error: true }, 'authentication_failed', 'failed'],
    [{ is_error: true }, 'rate_limit', { failure: 'request_limit' }],
    [{ is_error: true }, 'max_output_tokens', { failure: 'token_limit' }],
    [{ is_error: true }, undefined, 'failed'],
  ]) {
    const turn = conversation();
    if (error) {
      turn.assistant('msg_error', [text('private error')], { error });
    }
    assert.deepEqual(turn.finish({ result: 'private error', errors: ['private error'], ...result }), expected);
    assert.equal(turn.events.length, 1);
    assert.equal(turn.events[0].type, 'turn_usage');
  }
});

void test('emits compacted when a compact_boundary system message arrives during a turn', () => {
  const turn = conversation();
  turn.send({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 12_000, post_tokens: 3000 } });
  assert.deepEqual(turn.events, [{ type: 'compacted' }]);
});
