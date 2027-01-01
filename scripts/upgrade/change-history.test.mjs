import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { changeHistory } from '../../migrations/change-history.mjs';
import { resolveCwdCheckout } from '../../server/dist/conversation-change-history/git.js';
import { HistoryLog, rootRefComponent, rootStorageName } from '../../server/dist/conversation-change-history/log.js';
import { runRecorderGit } from '../../server/dist/git-process.js';

async function fixture(t) {
  const stateDir = await mkdtemp(join(tmpdir(), 'history-upgrade-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const repo = join(stateDir, 'repo');
  await mkdir(repo);
  const git = async (args, input) => (await runRecorderGit(repo, args, { input, isolateEnvironment: true, disableHooks: true })).toString().trim();
  await git(['init', '--template=']);
  const { value: checkout } = await resolveCwdCheckout(repo);
  const id = 'root / 你好';
  const from = `refs/pimote/session-history-v2/${rootRefComponent(id)}`;
  const to = `refs/pimote/conversation-history-v2/${rootRefComponent(id)}`;
  const owner = await git(['hash-object', '-w', '--stdin'], JSON.stringify({ version: 1, rootSessionId: id }));
  const tree = await git(['mktree'], '');
  await git(['update-ref', `${from}/owner`, owner]);
  await git(['update-ref', `${from}/trees/${tree}`, tree]);
  const records = [
    { type: 'scope', rootSessionId: id, location: { workspacePath: repo, sessionFilePath: 'session.jsonl' }, scope: [], refNamespace: 'owned-v2' },
    { type: 'timeline', historyId: 'extra', scope: [checkout] },
    { type: 'child', association: { sessionId: 'child', sessionFile: 'child.jsonl', target: { checkoutId: checkout.id, historyId: 'extra' } } },
    {
      type: 'point',
      historyId: 'extra',
      point: {
        id: 1,
        observations: { [checkout.id]: { kind: 'available', tree, omitted: [] } },
        source: { sessionId: 'child', messageEntryId: '1', metadata: { sessionId: 'untouched' } },
      },
    },
  ];
  const original = records.map((record) => `${JSON.stringify({ version: 1, ...record })}\n`).join('') + '{"type":';
  const name = `${rootStorageName(id)}.jsonl`;
  const source = join(stateDir, 'session-change-history', name);
  await mkdir(join(stateDir, 'session-change-history'));
  await writeFile(source, original);
  const log = new HistoryLog(stateDir);
  const migrate = (backup) => changeHistory({ stateDir, apply: !!backup, backupDir: backup && join(stateDir, 'migrations', backup), report() {} });
  return { stateDir, repo, git, id, from, to, tree, owner, original, source, name, log, migrate };
}

await test('converts child histories, preserves retained trees, and resumes after publication before source removal', async (t) => {
  const { stateDir, git, id, from, to, tree, original, source, name, log, migrate } = await fixture(t);
  await git(['pack-refs', '--all']);
  const before = await git(['show-ref']);
  assert.deepEqual(await migrate(), { pending: 1, deferred: 0 });
  assert.equal(await git(['show-ref']), before);
  await migrate('first');
  const state = await log.read(id);
  assert.equal(state.location.sessionFilePath, 'session.jsonl');
  assert.equal(state.associations[0].conversationId, 'child');
  assert.equal(state.associations[0].sessionFile, 'child.jsonl');
  assert.deepEqual(state.histories[0].points[0].source, { conversationId: 'child', messageEntryId: '1', metadata: { sessionId: 'untouched' } });
  assert.equal(await git(['for-each-ref', from]), '');
  assert.equal(await git(['rev-parse', `${to}/trees/${tree}`]), tree);
  assert.deepEqual(JSON.parse(await git(['cat-file', 'blob', `${to}/owner`])), { version: 1, rootConversationId: id });
  const backup = join(stateDir, 'migrations/first');
  assert.equal(await readFile(join(backup, 'session-change-history', name), 'utf8'), original);
  await writeFile(source, original);
  await migrate('resume');
  assert.deepEqual(await migrate(), { pending: 0, deferred: 0 });
  const undoDir = join(backup, 'history-refs');
  const undo = JSON.parse(await readFile(join(undoDir, (await readdir(undoDir))[0]), 'utf8'));
  await git(['hash-object', '-w', '--stdin'], undo.oldOwner);
  await git(['update-ref', '--no-deref', '--stdin'], undo.updateRefNoDerefStdin);
  assert.equal(await git(['show-ref']), before);
});

await test('a replacement checkout cannot claim the refs; retry after restoring it preserves new activity', async (t) => {
  const { git, id, repo, from, to, log, migrate } = await fixture(t);
  await rename(repo, `${repo}.away`);
  await mkdir(repo);
  await git(['init', '--template=']);
  assert.deepEqual(await migrate('first'), { pending: 1, deferred: 1 });
  assert.equal(await git(['for-each-ref']), '');
  assert.deepEqual(await migrate(), { pending: 0, deferred: 1 });
  await log.appendAssociation(id, { conversationId: 'new', target: null });
  await rm(repo, { recursive: true });
  await rename(`${repo}.away`, repo);
  assert.deepEqual(await migrate('retry'), { pending: 1, deferred: 0 });
  assert.deepEqual(await migrate(), { pending: 0, deferred: 0 });
  assert.equal(await git(['for-each-ref', from]), '');
  assert.ok(await git(['for-each-ref', to]));
  assert.equal((await log.read(id)).associations.at(-1).conversationId, 'new');
});

await test('refuses foreign owners, dangling symbolic destinations and diverging logs without removing source data', async (t) => {
  const { git, id, from, to, owner, original, source, log, migrate } = await fixture(t);
  await git(['update-ref', `${to}/owner`, owner]);
  await assert.rejects(migrate('conflict'), /owner mismatch/);
  await git(['update-ref', '-d', `${to}/owner`]);
  await git(['symbolic-ref', `${to}/owner`, 'refs/heads/unborn']);
  await assert.rejects(migrate('symbolic'), /history ref/);
  await log.create(id, { workspacePath: 'other' }, []);
  await assert.rejects(migrate(), /Conflicting conversation history/);
  assert.equal(await git(['rev-parse', `${from}/owner`]), owner);
  assert.equal(await readFile(source, 'utf8'), original);
});
