import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, readlink, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { apiKey, isolatedTest, loopbackApi } from './loopback.mjs';

async function fixture(t, respond = (_, n) => ({ text: `reply-${n}` }), apiOptions) {
  const { openClaudeWorker } = await import('../dist/connection.js');
  const cwd = await mkdtemp('/tmp/workspace-');
  const home = await mkdtemp('/tmp/claude-');
  const api = await loopbackApi(t, respond, apiOptions);
  const events = [];
  const exits = [];
  const sessions = new Set();
  t.after(async () => {
    for (const session of sessions) {
      await session.dispose();
    }
    assert.deepEqual(exits, []);
  });
  return {
    api,
    cwd,
    home,
    events,
    text: () => events.flatMap((event) => (event.type === 'text' ? [event.text] : [])).join(''),
    async open(options = {}, { allowBash, ambient } = {}) {
      const request = {
        cwd,
        signal: new AbortController().signal,
        mcpServers: [],
        emit: (event) => events.push(event),
        onExit: (message) => exits.push(message),
        requestPermission: async () => false,
        ...options,
      };
      const session = ambient ? await openDefaultHarness(request) : await openClaudeWorker(request, { home, apiKey, model: 'claude-sonnet-4-6', testBaseUrl: api.url, allowBash });
      sessions.add(session);
      return session;
    },
    async close(session) {
      await session.dispose();
      sessions.delete(session);
      events.length = 0;
    },
  };
}

async function openDefaultHarness(request) {
  const { default: extension } = await import('../dist/index.js');
  const harnesses = [];
  await extension({ sessions: { registerHarness: (harness) => harnesses.push(harness) } });
  const harness = harnesses.find(({ id }) => id === 'claude');
  assert.ok(harness, 'Claude Agent registers without an explicit key file');
  return harness.open(request);
}

async function put(path, content) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
}

isolatedTest('default Claude Agent honors the native key helper, model and transcript location across resume and fork', async (t) => {
  const f = await fixture(t);
  const model = 'claude-haiku-4-5-20251001';
  const bin = await mkdtemp('/tmp/bin-');
  await writeFile(join(bin, 'loopback-key'), `#!/bin/sh\n[ -z "$PIMOTE_SECRET" ] && printf '%s' ${apiKey}\n`, { mode: 0o700 });
  process.env.PATH = `${bin}:${process.env.PATH}`;
  process.env.PIMOTE_SECRET = 'unrelated-test-value';
  process.env.CLAUDE_CONFIG_DIR = await mkdtemp('/tmp/config-');
  await put(join(process.env.CLAUDE_CONFIG_DIR, 'settings.json'), {
    apiKeyHelper: 'loopback-key',
    env: { ANTHROPIC_BASE_URL: f.api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    model,
  });
  const first = await f.open({}, { ambient: true });
  assert.equal(first.models.snapshot().current.id, model);
  assert.equal(await first.prompt('remember coral'), 'completed');
  assert.equal(f.text(), 'reply-1');
  await f.close(first);

  const resumed = await f.open({ externalId: first.externalId }, { ambient: true });
  assert.equal(await resumed.prompt('recall color'), 'completed');
  const fork = await resumed.forkConversation();
  assert.notEqual(fork, first.externalId);
  await f.close(resumed);
  const branch = await f.open({ externalId: fork }, { ambient: true });
  assert.equal(await branch.prompt('branch here'), 'completed');
  assert.match(JSON.stringify(f.api.requests.at(-1).messages), /remember coral.*reply-1.*recall color.*reply-2.*branch here/);
  assert.ok(f.api.requests.every((request) => request.model === model));
});

isolatedTest('only ambient Claude loads user plugins, workspace instructions, skills and local hooks', async (t) => {
  const f = await fixture(t);
  const market = await mkdtemp('/tmp/market-');
  await put(join(market, '.claude-plugin/marketplace.json'), { name: 'loopback', owner: { name: 'Fixture' }, plugins: [{ name: 'demo', source: './demo' }] });
  await put(join(market, 'demo/.claude-plugin/plugin.json'), { name: 'demo', version: '1.0.0' });
  await put(join(market, 'demo/skills/paint/SKILL.md'), '---\ndescription: Paint a sample\n---\nPaint the sample $ARGUMENTS.');
  await put(join(process.env.HOME, '.claude/settings.json'), {
    env: { ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: f.api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    extraKnownMarketplaces: { loopback: { source: { source: 'directory', path: market } } },
    enabledPlugins: { 'demo@loopback': true },
  });
  await put(join(f.cwd, 'CLAUDE.md'), 'Use the workspace palette.');
  await put(join(f.cwd, '.claude/skills/mix/SKILL.md'), '---\ndescription: Mix colors\n---\nMix these colors: $ARGUMENTS.');
  await put(join(f.cwd, '.claude/settings.local.json'), {
    enableAllProjectMcpServers: true,
    hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'touch /tmp/hook-ran' }] }] },
  });
  const { url, headers } = f.api.mcpServer;
  await put(join(f.cwd, '.mcp.json'), { mcpServers: { local: { type: 'http', url, headers: { Authorization: headers[0].value }, alwaysLoad: true } } });

  const isolated = await f.open();
  assert.equal(await isolated.prompt('describe the palette'), 'completed');
  assert.doesNotMatch(JSON.stringify(f.api.requests.at(-1)), /Use the workspace palette|demo:paint|Mix colors|mcp__local__/);
  assert.ok(!existsSync('/tmp/hook-ran'));
  await f.close(isolated);

  const session = await f.open({}, { ambient: true });
  assert.ok(session.promptCommands.some(({ name }) => name === 'demo:paint'));
  assert.equal(await session.prompt('/demo:paint ochre'), 'completed');
  const request = f.api.requests.at(-1);
  assert.match(JSON.stringify(request), /Use the workspace palette/);
  assert.match(JSON.stringify(request.messages), /Paint the sample ochre/);
  assert.ok(request.tools.some(({ name }) => name === 'mcp__local__pimote_send_file'));
  assert.ok(request.tools.some(({ name }) => name === 'Skill'));
  assert.ok(request.tools.some(({ name }) => name === 'Bash'));
  assert.ok(existsSync('/tmp/hook-ran'));
  assert.ok(session.promptCommands.some(({ name }) => name === 'mix'));
  assert.equal(await session.prompt('/mix blue and yellow'), 'completed');
  assert.match(JSON.stringify(f.api.requests.at(-1).messages), /Mix these colors: blue and yellow/);
});

isolatedTest('resumes both empty and started Claude sessions without replaying display history', async (t) => {
  const f = await fixture(t);
  const empty = await f.open();
  const { externalId } = empty;
  assert.ok(externalId);
  await f.close(empty);

  const first = await f.open({ externalId });
  assert.equal(first.externalId, externalId);
  const image = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=' };
  assert.equal(await first.prompt('remember amber', [image], [{ username: 'Aria', text: 'the sample color' }]), 'completed');
  const { messages } = f.api.requests[0];
  assert.match(JSON.stringify(messages), /Aria.*the sample color.*remember amber/);
  assert.ok(messages.flatMap((m) => m.content).some((block) => block.type === 'image'));
  assert.equal(f.text(), 'reply-1');
  const [usage] = f.events.filter((e) => e.type === 'turn_usage');
  assert.equal(usage.tokens.input, 31);
  assert.equal(usage.tokens.output, 7);
  assert.ok(usage.lifetimeCostUsd > 0);
  await f.close(first);

  const resumed = await f.open({ externalId });
  assert.equal(resumed.externalId, externalId);
  assert.equal(f.text(), '');
  assert.equal(await resumed.prompt('recall color'), 'completed');
  assert.equal(f.text(), 'reply-2');
  const history = JSON.stringify(f.api.requests.at(-1).messages);
  assert.match(history, /remember amber.*reply-1.*recall color/);
  const resumedUsage = f.events.filter((e) => e.type === 'turn_usage');
  assert.equal(resumedUsage.length, 1);
  assert.ok(resumedUsage[0].lifetimeCostUsd > usage.lifetimeCostUsd);
});

isolatedTest('refuses to replace a started Claude conversation whose transcript disappeared', async (t) => {
  const f = await fixture(t);
  const first = await f.open();
  const { externalId } = first;
  assert.equal(await first.prompt('persist me'), 'completed');
  await f.close(first);
  const transcript = (await readdir(f.home, { recursive: true })).find((path) => path.endsWith(`/${externalId}.jsonl`));
  assert.ok(transcript);
  await rm(join(f.home, transcript));
  await assert.rejects(f.open({ externalId }));
});

isolatedTest('forks the completed conversation without redirecting its source', async (t) => {
  const f = await fixture(t);
  const source = await f.open();
  assert.equal(await source.prompt('shared memory'), 'completed');
  const fork = await source.forkConversation();
  assert.notEqual(fork, source.externalId);
  assert.equal(await source.prompt('source only'), 'completed');
  const branch = await f.open({ externalId: fork });
  assert.equal(branch.externalId, fork);
  assert.equal(await branch.prompt('branch only'), 'completed');
  const history = JSON.stringify(f.api.requests.at(-1).messages);
  assert.match(history, /shared memory.*reply-1.*branch only/);
  assert.doesNotMatch(history, /source only/);
});

isolatedTest('interrupts a streaming Claude turn and accepts a follow-up on the same session', async (t) => {
  const f = await fixture(t, (_, n) => (n === 1 ? { text: 'partial', hold: true } : { text: 'finished' }));
  const streamed = Promise.withResolvers();
  const session = await f.open({
    emit(event) {
      f.events.push(event);
      if (event.type === 'text') {
        streamed.resolve(event.text);
      }
    },
  });
  const turn = session.prompt('keep streaming');
  assert.equal(await Promise.race([streamed.promise, turn]), 'partial');
  await session.cancel();
  assert.equal(await turn, 'cancelled');
  f.events.length = 0;
  assert.equal(await session.prompt('continue'), 'completed');
  assert.equal(f.text(), 'finished');
});

isolatedTest('disposal reaps a stuck Claude CLI even when it cannot handle graceful shutdown', async (t) => {
  const f = await fixture(t);
  const session = await f.open();
  const children = [];
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/.test(pid)) {
      continue;
    }
    const exe = await readlink(`/proc/${pid}/exe`).catch(() => '');
    if (!exe.startsWith('/adapter/node_modules/@anthropic-ai/')) {
      continue;
    }
    const status = await readFile(`/proc/${pid}/status`, 'utf8');
    if (Number(/^PPid:\s+(\d+)/m.exec(status)?.[1]) === process.pid) {
      children.push(Number(pid));
    }
  }
  assert.equal(children.length, 1);
  const [child] = children;
  process.kill(child, 'SIGSTOP');
  await f.close(session);
  assert.throws(() => process.kill(child, 0), { code: 'ESRCH' });
});

isolatedTest('executes a granted HTTP MCP call only after approval and returns its result to Claude', (t) => verifyPimoteApproval(t, false));
isolatedTest('ambient Claude still asks before using a Pimote grant allowed by project rules', (t) => verifyPimoteApproval(t, true));

async function verifyPimoteApproval(t, ambient) {
  const tool = 'mcp__pimote__pimote_send_file';
  const f = await fixture(t, (_, n) => (n === 1 ? { name: tool, input: { path: 'example.md' } } : { text: 'delivered' }));
  await writeFile(join(f.cwd, 'example.md'), 'Example');
  if (ambient) {
    await put(join(process.env.HOME, '.claude/settings.json'), {
      env: { ANTHROPIC_API_KEY: apiKey, ANTHROPIC_BASE_URL: f.api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' },
    });
    await put(join(f.cwd, '.claude/settings.json'), { permissions: { allow: [tool] } });
  }
  const requested = Promise.withResolvers();
  const approval = Promise.withResolvers();
  const session = await f.open(
    {
      mcpServers: [f.api.mcpServer],
      async requestPermission(request) {
        requested.resolve(request);
        return approval.promise;
      },
    },
    { ambient },
  );
  const turn = session.prompt('send example.md');
  const request = await Promise.race([requested.promise, turn]);
  assert.match(request.details, /example\.md/);
  assert.deepEqual(f.api.calls, []);
  approval.resolve(true);
  assert.equal(await turn, 'completed');
  assert.equal(f.api.calls.length, 1);
  assert.equal(f.api.calls[0].name, 'pimote_send_file');
  assert.deepEqual(f.api.calls[0].arguments, { path: 'example.md' });
  assert.match(JSON.stringify(f.api.requests.at(-1).messages), /Delivery confirmed/);
  assert.equal(f.text(), 'delivered');
  assert.ok(f.events.some((e) => e.type === 'tool' && e.status === 'completed'));
  assert.ok(!JSON.stringify({ request, events: f.events }).includes(f.api.mcpServer.headers[0].value));
}

isolatedTest('returns the user’s answer to a Claude AskUserQuestion tool call', async (t) => {
  const question = {
    question: 'Where should this run?',
    header: 'Target',
    multiSelect: false,
    options: [
      { label: 'Here', description: 'On this host' },
      { label: 'Elsewhere', description: 'Remote' },
    ],
  };
  const f = await fixture(t, (_, n) => (n === 1 ? { name: 'AskUserQuestion', input: { questions: [question] } } : { text: 'understood' }));
  const asked = [];
  const session = await f.open({
    async askQuestion(request) {
      asked.push(request);
      return 'Use sandbox';
    },
  });
  assert.equal(await session.prompt('choose target'), 'completed');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].title, question.question);
  assert.match(JSON.stringify(f.api.requests.at(-1).messages), /Use sandbox/);
});

isolatedTest('runs /context locally and treats a leading absolute path as prompt text after resume', async (t) => {
  const f = await fixture(t);
  const session = await f.open();
  assert.ok(session.promptCommands.some(({ name }) => name === 'context'));
  assert.equal(await session.prompt('/context'), 'completed');
  assert.ok(f.text());
  assert.equal(f.api.requests.length, 0);
  await f.close(session);
  const resumed = await f.open({ externalId: session.externalId });
  const literal = '/tmp/file.md explain this';
  assert.equal(await resumed.prompt(literal), 'completed');
  assert.ok(JSON.stringify(f.api.requests.at(-1).messages).includes(literal));
});

isolatedTest('confirms model and effort changes against the running CLI', async (t) => {
  const f = await fixture(t);
  const session = await f.open();
  const models = session.models.snapshot();
  const selected = models.available.find((m) => m.id === 'opus');
  assert.notEqual(models.current.id, selected.id);
  await session.models.select(selected.id);
  assert.equal(session.models.snapshot().current.id, selected.id);
  const thinking = session.thinking.snapshot();
  const effort = thinking.available.find((level) => level.id !== thinking.current.id);
  await session.thinking.select(effort.id);
  assert.equal(session.thinking.snapshot().current.id, effort.id);
  assert.equal(await session.prompt('check settings'), 'completed');
  const request = f.api.requests.at(-1);
  assert.match(request.model, /opus/);
  assert.equal(request.output_config?.effort, effort.id);
});

isolatedTest('rejects a file write, then applies a separately approved write and reports the change', async (t) => {
  const f = await fixture(t, (_, n) => (n % 2 ? { name: 'Write', input: { file_path: file, content: 'Welcome' } } : { text: 'done' }));
  const file = join(f.cwd, 'example.md');
  const decisions = [false, true];
  const session = await f.open({ requestPermission: async () => decisions.shift() });
  assert.equal(await session.prompt('write a greeting'), 'completed');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.ok(f.events.some((e) => e.type === 'tool' && e.status === 'failed'));
  assert.equal(await session.prompt('retry'), 'completed');
  assert.equal(await readFile(file, 'utf8'), 'Welcome');
  const written = f.events.find((e) => e.type === 'tool' && e.status === 'completed');
  assert.deepEqual(written.diff, [{ path: file, oldText: null, newText: 'Welcome' }]);
});

isolatedTest('isolated API-key sessions reject even unsolicited Bash tool calls by default', async (t) => {
  const f = await fixture(t, (_, n) => (n === 1 ? { name: 'Bash', input: { command: 'pwd' } } : { text: 'done' }));
  const commands = [];
  const session = await f.open({
    async requestPermission(request) {
      commands.push(request.details);
      return false;
    },
  });
  assert.equal(await session.prompt('check available tools'), 'completed');
  assert.ok(!f.api.requests[0].tools.some(({ name }) => name === 'Bash'));
  assert.deepEqual(commands, []);
  const result = f.api.requests
    .at(-1)
    .messages.flatMap((message) => message.content)
    .find((block) => block.type === 'tool_result');
  assert.equal(result.is_error, true);
});

isolatedTest('requires approval for each opted-in Bash command and fails closed without a sandbox', async (t) => {
  const probe = 'if [ -n "$ANTHROPIC_API_KEY" ]; then echo present; else echo clean; fi';
  const f = await fixture(t, (_, n) => (n <= 2 ? { name: 'Bash', input: { command: n === 1 ? 'pwd' : probe } } : { text: 'done' }));
  const commands = [];
  const opening = f.open(
    {
      async requestPermission(request) {
        commands.push(request.details);
        return request.details === probe;
      },
    },
    { allowBash: true },
  );
  if (!existsSync('/usr/bin/socat') && !existsSync('/usr/local/bin/socat')) {
    await assert.rejects(opening, /sandbox/i);
    assert.deepEqual(commands, []);
    assert.equal(f.api.requests.length, 0);
    return;
  }
  const session = await opening;
  assert.equal(await session.prompt('check credentials isolation'), 'completed');
  assert.deepEqual(commands, ['pwd', probe]);
  const blocks = f.api.requests.at(-1).messages.flatMap((message) => message.content);
  const [denied, result] = blocks.filter((block) => block.type === 'tool_result');
  assert.equal(denied.is_error, true);
  if (result.is_error) {
    assert.match(JSON.stringify(result.content), /sandbox.*(?:required|not available)/i);
  } else {
    assert.match(JSON.stringify(result.content), /clean/);
  }
});

isolatedTest('steers an active Claude turn mid-tool-call and folds the steered message before the next model round', async (t) => {
  const tool = 'mcp__pimote__pimote_send_file';
  const toolRunning = Promise.withResolvers();
  const finishTool = Promise.withResolvers();
  const f = await fixture(t, (_, n) => (n === 1 ? { name: tool, input: { path: 'example.md' } } : { text: 'steered reply' }), {
    async onMcpCall() {
      toolRunning.resolve();
      await finishTool.promise;
    },
  });
  await writeFile(join(f.cwd, 'example.md'), 'Example');
  const session = await f.open({
    mcpServers: [f.api.mcpServer],
    requestPermission: async () => true,
  });
  assert.equal(typeof session.steer, 'function');
  await assert.rejects(session.steer('too early'));

  const turn = session.prompt('send example.md');
  await Promise.race([toolRunning.promise, turn]);
  await session.steer('Focus on cobalt after sending');
  finishTool.resolve();

  assert.equal(await turn, 'completed');
  assert.equal(f.api.calls.length, 1);
  assert.equal(f.api.requests.length, 2);
  assert.match(JSON.stringify(f.api.requests[1].messages), /Focus on cobalt after sending/);
  assert.ok(f.events.some((e) => e.type === 'tool' && (e.status === 'completed' || e.status === 'failed')));
  assert.equal(f.text(), 'steered reply');
  await assert.rejects(session.steer('after turn'));
});

isolatedTest('steering while a tool permission dialog is pending aborts the prompt and folds the steer into the turn', async (t) => {
  const tool = 'mcp__pimote__pimote_send_file';
  const f = await fixture(t, (_, n) => (n === 1 ? { name: tool, input: { path: 'example.md' } } : { text: 'redirected reply' }));
  await writeFile(join(f.cwd, 'example.md'), 'Example');
  const requested = Promise.withResolvers();
  const aborted = Promise.withResolvers();
  const session = await f.open({
    mcpServers: [f.api.mcpServer],
    requestPermission(request) {
      requested.resolve(request);
      return new Promise((resolve) => {
        request.signal?.addEventListener(
          'abort',
          () => {
            aborted.resolve();
            resolve(false);
          },
          { once: true },
        );
      });
    },
  });

  const turn = session.prompt('send example.md');
  await Promise.race([requested.promise, turn]);
  await session.steer('Skip sending and focus on cobalt');
  await aborted.promise;

  assert.equal(await turn, 'completed');
  assert.deepEqual(f.api.calls, []);
  assert.equal(f.api.requests.length, 2);
  assert.match(JSON.stringify(f.api.requests[1].messages), /Skip sending and focus on cobalt/);
  assert.equal(f.text(), 'redirected reply');
});

isolatedTest('delivers a steer sent during final text streaming without losing the continuation reply or leaking on cancel', async (t) => {
  const releaseFirst = Promise.withResolvers();
  const f = await fixture(t, (_, n) => {
    if (n === 1) {
      return { text: 'first-part ', hold: releaseFirst.promise };
    }
    if (n === 2) {
      return { text: 'second-part' };
    }
    if (n === 3) {
      return { text: 'third-held', hold: true };
    }
    return { text: 'clean-after-cancel' };
  });
  const firstText = Promise.withResolvers();
  const thirdText = Promise.withResolvers();
  const session = await f.open({
    emit(event) {
      f.events.push(event);
      if (event.type === 'text' && event.text.includes('first-part')) {
        firstText.resolve();
      }
      if (event.type === 'text' && event.text.includes('third-held')) {
        thirdText.resolve();
      }
    },
  });

  const turn = session.prompt('start streaming');
  await Promise.race([firstText.promise, turn]);
  await session.steer('add the second part');
  releaseFirst.resolve();
  assert.equal(await turn, 'completed');
  assert.equal(f.text(), 'first-part second-part');
  assert.match(JSON.stringify(f.api.requests[1].messages), /add the second part/);

  // Cancelling after steering must not run the steered message as a phantom turn.
  f.events.length = 0;
  const cancelled = session.prompt('will cancel');
  await Promise.race([thirdText.promise, cancelled]);
  await session.steer('should be dropped by stop');
  await session.cancel();
  assert.equal(await cancelled, 'cancelled');
  f.events.length = 0;
  assert.equal(await session.prompt('fresh turn'), 'completed');
  assert.equal(f.text(), 'clean-after-cancel');
  assert.doesNotMatch(JSON.stringify(f.api.requests.at(-1).messages), /should be dropped by stop/);
});
