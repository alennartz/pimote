import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { freePort, gitInit, seedSession, stopPimote, waitForListening } from '../../tools/manual-test/lib/sandbox.mjs';
import { seedSessionDir } from '../../tools/manual-test/lib/session-dir.mjs';
import { WsProbe } from '../../tools/manual-test/lib/ws-probe.mjs';
import { validateBrowser } from './browser.mjs';
import { historySnapshot, seedHistory } from './history.mjs';

const run = promisify(execFile);
const root = resolve(import.meta.dirname, '../..');
const previousRoot = resolve(process.argv[2]);
const real = process.argv[3] === '--real';
if (real && (root !== '/candidate' || previousRoot !== '/previous' || process.execPath !== '/node')) {
  throw new Error('Use make validate-upgrade-real to run in the offline sandbox');
}
const home = await mkdtemp(join(tmpdir(), 'pimote-upgrade-'));
const stateDir = join(home, 'state/pimote');
const config = join(home, 'config/pimote/config.json');
const agentDir = join(home, 'agent');
const env = {
  HOME: home,
  PIMOTE_UPGRADE_TMP: home,
  PATH: process.env.PATH,
  NODE_ENV: 'production',
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_STATE_HOME: join(home, 'state'),
  XDG_DATA_HOME: join(home, 'data'),
  XDG_CACHE_HOME: join(home, 'cache'),
  PI_CODING_AGENT_DIR: agentDir,
  GIT_CONFIG_NOSYSTEM: '1',
};
const failures = new Set();
function check({ name, ok, detail }) {
  if (ok) {
    console.log(`PASS ${name}`);
    return;
  }
  failures.add(name);
  console.error(`FAIL ${name}${detail ? `: ${detail}` : ''}`);
}

function compare(stage, expected, actual) {
  const passed = [];
  for (const [section, a] of Object.entries(expected)) {
    const b = actual[section];
    if (isDeepStrictEqual(a, b)) {
      passed.push(section);
      continue;
    }
    const labels = [];
    if (Array.isArray(a)) {
      const byId = section === 'catalog' ? new Map(b.map((row) => [row.id, row])) : undefined;
      a.forEach((row, i) => {
        if (isDeepStrictEqual(row, byId ? byId.get(row.id) : b?.[i])) {
          return;
        }
        const identity = typeof row === 'string' ? row : [row.user, row.id ?? row.slug ?? row.path].filter(Boolean).join('/');
        labels.push(real || !identity ? `#${i + 1}` : identity);
      });
    } else if (section === 'history') {
      Object.keys(a).forEach((key, i) => {
        if (a[key] !== b?.[key]) {
          labels.push(real ? `#${i + 1}` : key);
        }
      });
    }
    const count = Array.isArray(a) ? `${a.length} → ${b?.length ?? 0}` : '';
    const sample = labels.length ? `${labels.length} changed (${labels.slice(0, 4).join(', ')}${labels.length > 4 ? ', …' : ''})` : '';
    check({ name: `${stage}: ${section}`, ok: false, detail: [count, sample].filter(Boolean).join('; ') });
  }
  if (passed.length) {
    console.log(`PASS ${stage}: ${passed.join(', ')}`);
  }
}

async function inventory(before, id) {
  const source = before ? previousRoot : root;
  const { stdout } = await run(process.execPath, [join(import.meta.dirname, 'inventory.mjs'), source, before ? 'before' : 'after'], {
    cwd: home,
    env,
    maxBuffer: 32 * 1024 * 1024,
  });
  return { ...JSON.parse(stdout), ...(await historySnapshot(source, before, stateDir, id)) };
}

async function migrate(interrupt = false) {
  const preload = interrupt ? ['--import', join(import.meta.dirname, 'interrupt.mjs')] : [];
  const worker = run(process.execPath, [...preload, join(root, 'migrations/cli.mjs'), '--apply', '--offline'], { cwd: home, env });
  if (interrupt) {
    await assert.rejects(worker, { signal: 'SIGKILL' }, 'Migration did not reach the interruption checkpoint');
  } else {
    const { stdout } = await worker;
    console.log(stdout.trim());
  }
}

async function serve(source, action) {
  const port = await freePort();
  const server = spawn(process.execPath, [join(source, 'bin/pimote.js'), '--loopback', '--port', String(port)], { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  const capture = (chunk) => {
    log = (log + chunk).slice(-3000);
  };
  server.stdout.on('data', capture);
  server.stderr.on('data', capture);
  try {
    await waitForListening(server, port, 'startup output');
    if (action) {
      await action(port);
    }
  } catch (error) {
    console.error(log);
    throw error;
  } finally {
    if (!server.signalCode) {
      await stopPimote(server);
    }
  }
}

async function probe(port, before, { workspacePath, id, serverId }) {
  const noun = before ? 'session' : 'conversation';
  const socket = new WsProbe(port, 'upgrade', 'Browser');
  const send = async (command) => {
    const result = await socket.send(command);
    assert(result.success, `${command.type}: ${result.error}`);
    return result.data;
  };
  await socket.open();
  try {
    const target = { [`${noun}Id`]: `${serverId}~${id}` };
    await send({ type: `open_${noun}`, ...target, workspacePath });
    if (before) {
      await send({ type: 'set_session_name', ...target, name: 'Release notes' });
    }
    const { messages } = await send({ type: 'get_messages', ...target });
    const listing = await send({ type: `list_${noun}s`, workspacePath, includeArchived: true });
    const catalog = listing[`${noun}s`].map(({ id, name, archived, firstMessage }) => ({ id, name, archived: !!archived, firstMessage })).sort((a, b) => a.id.localeCompare(b.id));
    return { catalog, transcript: messages.map(({ role, content }) => ({ role, content })) };
  } finally {
    socket.close();
  }
}

async function synthetic() {
  const workspacePath = join(home, 'repo');
  await gitInit(workspacePath, 'main', { env });
  const sessions = join(agentDir, 'sessions');
  const transcript = async (text) => {
    const id = await seedSession(sessions, workspacePath, text, 'Ready for review', { idleMarker: 'session-idle' });
    const dir = seedSessionDir(sessions, workspacePath);
    return {
      id,
      file: join(
        dir,
        (await readdir(dir)).find((file) => file.endsWith(`${id}.jsonl`)),
      ),
    };
  };
  const marker = 'Upgrade continuity probe';
  const { id, file: sessionFile } = await transcript(marker);
  const second = await transcript('Parked conversation');
  const archive = await transcript('Archived conversation');
  // An offline catalog lets Pimote recreate parked drafts without credentials or a live provider.
  const provider = { baseUrl: 'http://127.0.0.1:1/v1', api: 'openai-completions', apiKey: 'fixture', models: [{ id: 'fixture', name: 'Fixture' }] };
  await writeFile(join(agentDir, 'models.json'), JSON.stringify({ providers: { fabricated: provider } }));
  await writeFile(config, JSON.stringify({ roots: [workspacePath], updateCheck: false }));
  await run(process.execPath, [join(import.meta.dirname, 'seed.mjs'), previousRoot, workspacePath, id, archive.id, archive.file, second.id], { cwd: home, env });
  await seedHistory({ previousRoot, stateDir, workspacePath, id, sessionFile });
  const serverId = (await readFile(join(stateDir, 'federation-id'), 'utf8')).trim();
  const fixture = { workspacePath, id, serverId };
  let wire;
  await serve(previousRoot, async (port) => {
    wire = await probe(port, true, fixture);
  });
  assert.equal(wire.catalog.filter((row) => row.archived).length, 1);
  assert(wire.catalog.some((row) => row.name === 'Release notes'));
  assert(JSON.stringify(wire.transcript).includes(marker));
  const before = await inventory(true, id);
  for (const key of ['refs', 'schedule', 'pending', 'archive', 'reports', 'downloads', 'apps', 'federation']) {
    assert(before[key].length, `Missing baseline ${key}`);
  }
  assert(
    before.schedule.some((row) => row.followUp && row.park?.conversationIds.includes(id)),
    'Missing parked follow-up',
  );
  assert(
    before.apps.some((app) => app.createdBy === id),
    'Missing App creator',
  );
  assert(before.config.doneCriteria, 'Missing completion criteria');
  console.log('PASS previous server, saved state, transcript and Git review');
  const backup = join(home, 'original');
  for (const dir of ['config', 'state', 'agent']) {
    await cp(join(home, dir), join(backup, dir), { recursive: true });
  }
  await migrate();
  await serve(root);
  const after = await inventory(false, id);
  compare('upgrade', before, after);
  await migrate();
  await serve(root);
  compare('second startup', after, await inventory(false, id));
  for (const dir of ['config', 'state', 'agent']) {
    await rm(join(home, dir), { recursive: true });
    await cp(join(backup, dir), join(home, dir), { recursive: true });
  }
  await migrate(true);
  await migrate();
  await serve(root);
  const recovered = await inventory(false, id);
  check({
    name: 'Recovery after interruption',
    ok: isDeepStrictEqual(before, recovered),
    detail: isDeepStrictEqual(after, recovered) ? 'Same losses as uninterrupted startup' : 'Recovered state differs from the original',
  });
  await serve(root, async (port) => {
    try {
      compare('WebSocket', wire, await probe(port, false, fixture));
    } catch (error) {
      check({ name: 'WebSocket reopen', ok: false, detail: error.message });
    }
    const name = 'Conversation deep link';
    try {
      check({ name, ok: await validateBrowser({ ...fixture, marker, baseUrl: `http://127.0.0.1:${port}` }), detail: 'Opened the wrong conversation' });
    } catch (error) {
      check({ name, ok: false, detail: error.message });
    }
  });
  const saved = await inventory(false, id);
  check({
    name: 'Profile membership after client writes',
    ok: before.refs.every((ref) => saved.refs.some((row) => isDeepStrictEqual(ref, row))),
  });
}

try {
  await mkdir(stateDir, { recursive: true });
  await mkdir(join(home, 'config/pimote'), { recursive: true });
  if (real) {
    const { rehearse } = await import('./rehearse.mjs');
    await rehearse({ home, stateDir, config, env, root, previousRoot, inventory, compare, migrate });
  } else {
    await synthetic();
  }
  console.log(`${failures.size} failed upgrade checks`);
  if (failures.size) {
    process.exitCode = 1;
  }
} finally {
  await rm(home, { recursive: true, force: true });
}
