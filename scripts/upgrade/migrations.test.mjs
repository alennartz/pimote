import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';

async function installation(t) {
  const home = await mkdtemp(join(tmpdir(), 'pimote-migration-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, XDG_STATE_HOME: join(home, 'state'), XDG_CONFIG_HOME: join(home, 'config'), PATH: process.env.PATH };
  const state = join(env.XDG_STATE_HOME, 'pimote');
  const config = join(env.XDG_CONFIG_HOME, 'pimote');
  await mkdir(state, { recursive: true });
  await mkdir(config, { recursive: true });
  const cli = resolve(import.meta.dirname, '../../migrations/cli.mjs');
  const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { env, cwd: home });
  return { state, config, run, apply: () => run('--apply', '--offline') };
}

await test('preview, apply and repeat a mixed installation without touching user-defined fields or replacing backups', async (t) => {
  const { state, config, run, apply } = await installation(t);
  const path = join(state, 'user-profiles.json');
  const raw = JSON.stringify({
    version: 1,
    users: {
      sessions: {
        sessions: [{ sessionId: 'one', workspacePath: '/repo' }],
        views: [{ sessionId: 'child', rootSessionId: 'one', workspacePath: '/repo', path: ['sub'] }],
        schedule: [{ sessionId: 'one', park: { kind: 'mixed', sessionIds: ['two'], taskIds: ['task'] } }],
        participation: { sessionId: 'literal' },
      },
      ['__proto__']: { conversations: [], selectedConversationId: null },
    },
  });
  const settings = join(config, 'config.json');
  await writeFile(path, raw);
  await writeFile(settings, JSON.stringify({ sessionDoneCriteria: 'sessions', extra: { sessionId: 'untouched' } }));
  const { stdout } = await run();
  assert.match(stdout, /user-profiles\.json/);
  await assert.rejects(run('--apply'));
  assert.equal(await readFile(path, 'utf8'), raw);
  assert.deepEqual(await readdir(state), ['user-profiles.json']);
  await apply();
  const { users } = JSON.parse(await readFile(path, 'utf8'));
  assert.deepEqual(users.sessions, {
    conversations: [{ conversationId: 'one', workspacePath: '/repo' }],
    views: [{ conversationId: 'child', rootConversationId: 'one', workspacePath: '/repo', path: ['sub'] }],
    schedule: [{ conversationId: 'one', park: { kind: 'mixed', conversationIds: ['two'], taskIds: ['task'] } }],
    participation: { sessionId: 'literal' },
  });
  assert(Object.hasOwn(users, '__proto__'));
  assert.deepEqual(JSON.parse(await readFile(settings, 'utf8')), { conversationDoneCriteria: 'sessions', extra: { sessionId: 'untouched' } });
  const runs = join(state, 'migrations');
  const [first] = await readdir(runs);
  const original = join(runs, first, 'user-profiles.json');
  assert.equal(await readFile(original, 'utf8'), raw);
  assert.equal((await stat(original)).mode & 0o077, 0);
  await apply();
  assert.deepEqual(await readdir(runs), [first]);
});

await test('an installation with shared parks can still run the conversation migration', async (t) => {
  const { state, apply } = await installation(t);
  const path = join(state, 'user-profiles.json');
  const raw = JSON.stringify({ version: 2, users: { alice: { conversations: [] } }, parks: { one: { kind: 'manual' } } });
  await writeFile(path, raw);
  await apply();
  assert.equal(await readFile(path, 'utf8'), raw);
});

await test('preflight rejects conflicts and symlinks before publishing another file, and resumes after archive publication', async (t) => {
  const { state, apply } = await installation(t);
  const path = join(state, 'user-profiles.json');
  const old = join(state, 'session-metadata.json');
  const current = join(state, 'conversation-metadata.json');
  const profile = JSON.stringify({ version: 1, users: { alice: { sessions: [] } } });
  const entries = { '/archived': { archived: true } };
  await writeFile(path, profile);
  await writeFile(old, JSON.stringify({ version: 1, sessions: entries }));
  await writeFile(current, JSON.stringify({ version: 1, conversations: {} }));
  await assert.rejects(apply(), /different data/);
  assert.equal(await readFile(path, 'utf8'), profile);
  await rm(current);
  await symlink(old, current);
  await assert.rejects(apply());
  assert.equal(await readFile(path, 'utf8'), profile);
  await rm(current);
  const published = JSON.stringify({ version: 1, conversations: entries });
  await writeFile(current, published);
  await apply();
  assert.equal(await readFile(current, 'utf8'), published);
  await assert.rejects(stat(old), { code: 'ENOENT' });
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')).users.alice.conversations, []);
});
