import assert from 'node:assert/strict';
import { access, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';

import { WsProbe } from '../lib/ws-probe.mjs';
import { startSandbox } from './sandbox.mjs';

await test('serves one fixture and runs its README tool call with the mock model', async (t) => {
  const controller = new AbortController();
  const sandbox = await startSandbox({ signal: controller.signal });
  t.after(sandbox.close);
  const { hostname, port } = new URL(sandbox.url);
  assert.equal(hostname, '127.0.0.1');
  const probe = new WsProbe(port, 'ux-sandbox-test');
  t.after(() => probe.close());
  await probe.open();
  const { workspaces } = (await probe.listWorkspaces()).data;
  assert.deepEqual(
    workspaces.map((workspace) => workspace.repo?.path),
    [sandbox.workspaceDir],
  );
  const { conversationId } = (await probe.send({ type: 'open_conversation', workspacePath: sandbox.workspaceDir })).data;
  const { model } = (await probe.send({ type: 'get_state', conversationId })).data.state;
  assert.equal(`${model?.provider}/${model?.id}`, 'mock/mock');
  assert.equal((await probe.send({ type: 'prompt', conversationId, message: 'mock:\ntool read {"path":"README.md"}\nnext\ntext "Done."' })).success, true);
  await probe.waitForEvent('agent_end', (event) => event.conversationId === conversationId);
  const { messages } = (await probe.send({ type: 'get_messages', conversationId })).data;
  const readme = await readFile(join(sandbox.workspaceDir, 'README.md'), 'utf8');
  assert.ok(messages.some((msg) => msg.content.some((block) => block.type === 'tool_result' && block.result === readme)));
  probe.close();

  controller.abort();
  await sandbox.close();
  await assert.rejects(access(sandbox.workspaceDir), { code: 'ENOENT' });
  await assert.rejects(fetch(sandbox.url));
});

await test('refuses a cancelled start', async () => {
  const reason = new Error('cancelled');
  await assert.rejects(startSandbox({ signal: AbortSignal.abort(reason) }), reason);
});
