import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { auditHost } from './audit.mjs';
import { runCutoverPlan } from './cutover-runner.mjs';
import { inspectService } from './inspect-service.mjs';
import { encodeSessionDirName, exists, parseCommonArgs } from './lib.mjs';
import { migrateHostState } from './migrate-host-state.mjs';
import { migrateTranscripts } from './migrate-transcripts.mjs';
import { migrateWorkspaces } from './migrate-workspaces.mjs';
import { detectTarget, stagePortable } from './stage-portable.mjs';

function git(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  }).trim();
}

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'rebrand-migrate-test-'));
  const home = join(root, 'home');
  const xdgConfig = join(home, '.config');
  const xdgState = join(home, '.local', 'state');
  const xdgCache = join(home, '.cache');
  const xdgData = join(home, '.local', 'share');
  const agentDir = join(home, '.pi', 'agent');
  const reposRoot = join(home, 'repos');

  const oldConfig = join(xdgConfig, 'pimote');
  const oldState = join(xdgState, 'pimote');
  const oldCache = join(xdgCache, 'pimote');
  const oldManager = join(oldState, 'manager');
  const taskId = '11111111-2222-4333-8444-555555555555';
  const oldTaskWorktree = join(oldState, 'tasks', 'worktrees', taskId);

  await mkdir(join(oldConfig, 'extensions'), { recursive: true });
  await mkdir(oldManager, { recursive: true });
  await mkdir(join(oldState, 'tasks', 'records'), { recursive: true });
  await mkdir(join(oldState, 'tasks', 'worktrees'), { recursive: true });
  await mkdir(join(oldState, 'projects'), { recursive: true });
  await mkdir(join(oldState, 'static-host'), { recursive: true });
  await mkdir(join(oldState, 'file-downloads'), { recursive: true });
  await mkdir(join(oldCache, 'attachments'), { recursive: true });
  await mkdir(reposRoot, { recursive: true });

  // Primary git repo with archived/history refs and an active task worktree.
  const appRepo = join(reposRoot, 'app');
  await mkdir(appRepo, { recursive: true });
  git(appRepo, ['init', '-b', 'main']);
  await writeFile(join(appRepo, 'README.md'), '# App\n');
  git(appRepo, ['add', 'README.md']);
  git(appRepo, ['commit', '-m', 'init']);
  const headSha = git(appRepo, ['rev-parse', 'HEAD']);
  git(appRepo, ['update-ref', `refs/pimote/archived/${taskId}/root`, headSha]);
  git(appRepo, ['update-ref', 'refs/pimote/session-history-v2/sess-1/0', headSha]);
  git(appRepo, ['worktree', 'add', '--detach', oldTaskWorktree, 'HEAD']);

  // Hub repo with tracked .pimote-hub.json, AGENTS.md managed block, and generated baseline.
  const hubRepo = join(reposRoot, 'my-hub');
  await mkdir(hubRepo, { recursive: true });
  git(hubRepo, ['init', '-b', 'main']);
  const hubManifest = `${JSON.stringify({ version: 1, members: [{ name: 'app', source: '../app' }] }, null, 2)}\n`;
  const hubAgents = `# Hub\n\nCustom user prose mentioning pimote stays untouched.\n\n<!-- pimote:members (managed block) -->\n- app (code): read nested AGENTS.md for context.\n<!-- /pimote:members -->\n`;
  await writeFile(join(hubRepo, '.pimote-hub.json'), hubManifest);
  await writeFile(join(hubRepo, 'AGENTS.md'), hubAgents);
  await writeFile(join(hubRepo, '.gitignore'), '/app\n');
  git(hubRepo, ['add', '.pimote-hub.json', 'AGENTS.md', '.gitignore']);
  git(hubRepo, ['commit', '-m', 'init hub']);
  await mkdir(join(hubRepo, '.git', 'info'), { recursive: true });
  await writeFile(
    join(hubRepo, '.git', 'info', 'pimote-generated-baseline.json'),
    JSON.stringify({ '.pimote-hub.json': hubManifest, 'AGENTS.md': hubAgents, '.gitignore': '/app\n' }),
  );

  // Config & env files.
  await writeFile(
    join(oldConfig, 'config.json'),
    JSON.stringify(
      {
        roots: [reposRoot],
        managerRoot: oldManager,
        appName: 'Pimote',
        defaultTheme: 'pimote/dark',
        vapidEmail: 'pimote@localhost',
        apps: {
          publicUrlTemplate: 'https://{slug}.apps.example.com',
          caddyAdminUrl: 'http://127.0.0.1:2019',
          caddyServerName: 'pimote_apps',
        },
        personaExtensions: [join(oldConfig, 'extensions', 'custom.ts')],
      },
      null,
      2,
    ),
  );
  await writeFile(
    join(oldConfig, 'themes.json'),
    JSON.stringify({ version: 1, themes: [{ id: 'custom/night', name: 'Night', extends: 'pimote/dark' }] }, null, 2),
  );
  await writeFile(join(oldConfig, 'env'), `PIMOTE_PORT=3000\nPIMOTE_STATE_DIR=${oldState}\nOTHER_VAR=keep\n`);
  await writeFile(join(oldConfig, 'extensions', 'custom.ts'), 'export default () => {};\n');

  // State files.
  const serverUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  await writeFile(join(oldState, 'federation-id'), `${serverUuid}\n`);
  await writeFile(
    join(oldState, 'tasks', 'records', `${taskId}.json`),
    JSON.stringify({
      id: taskId,
      name: 'rebrand',
      state: 'active',
      primary: appRepo,
      path: oldTaskWorktree,
      checkouts: [{ name: 'app', source: appRepo, mode: 'worktree' }],
    }),
  );

  // Pi session dirs and transcripts.
  const oldManagerSessionDir = join(agentDir, 'sessions', encodeSessionDirName(oldManager, home));
  const oldTaskSessionDir = join(agentDir, 'sessions', encodeSessionDirName(oldTaskWorktree, home));
  const appSessionDir = join(agentDir, 'sessions', encodeSessionDirName(appRepo, home));
  await mkdir(oldManagerSessionDir, { recursive: true });
  await mkdir(oldTaskSessionDir, { recursive: true });
  await mkdir(appSessionDir, { recursive: true });

  const oldManagerSessionFile = join(oldManagerSessionDir, '2026-01-01_mgr.jsonl');
  const oldTaskSessionFile = join(oldTaskSessionDir, '2026-01-02_task.jsonl');
  const appSessionFile = join(appSessionDir, '2026-01-03_app.jsonl');

  await writeFile(
    oldManagerSessionFile,
    [
      JSON.stringify({ type: 'session', id: 'mgr-1', cwd: oldManager, timestamp: '2026-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'custom_message', customType: 'pimote:session-message', content: 'hello from peer' }),
      JSON.stringify({
        type: 'message',
        message: {
          role: 'user',
          content: [
            { type: 'text', text: `See ${join(oldCache, 'attachments', 'a.png')} and keep prose about pimote intact` },
          ],
        },
      }),
    ].join('\n') + '\n',
  );

  await writeFile(
    oldTaskSessionFile,
    [
      JSON.stringify({
        type: 'session',
        id: 'task-1',
        cwd: oldTaskWorktree,
        parentSession: oldManagerSessionFile,
        timestamp: '2026-01-02T00:00:00Z',
      }),
      JSON.stringify({ type: 'custom', customType: 'pimote-task-workspace', data: { primary: appRepo } }),
      JSON.stringify({ type: 'custom', customType: 'pimote:chat-post', data: { message: 'hi' } }),
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'toolCall', name: 'pimote_ask_manager', id: 'tc1', arguments: {} }] },
      }),
      JSON.stringify({
        type: 'message',
        message: { role: 'toolResult', toolName: 'pimote_ask_manager', content: [{ type: 'text', text: '{}' }] },
      }),
    ].join('\n') + '\n',
  );

  await writeFile(
    appSessionFile,
    [
      JSON.stringify({ type: 'session', id: 'app-1', cwd: appRepo, timestamp: '2026-01-03T00:00:00Z' }),
      JSON.stringify({ type: 'custom', customType: 'pimote:voice:interrupt', data: {} }),
    ].join('\n') + '\n',
  );

  await writeFile(
    join(oldState, 'user-profiles.json'),
    JSON.stringify({
      version: 1,
      notificationClock: 1,
      users: {
        alex: {
          selectedThemeId: 'pimote/dark',
          sessions: [{ sessionId: 'task-1', workspacePath: oldTaskWorktree }],
          views: [{ sessionId: 'mgr-1', workspacePath: oldManager }],
          order: ['task-1'],
          selectedSessionId: 'task-1',
          pending: [],
          orderVersion: 1,
        },
      },
    }),
  );
  await writeFile(
    join(oldState, 'projects', 'registry.json'),
    JSON.stringify({ version: 1, overrides: { [oldManager]: { favorite: true }, [appRepo]: { tags: ['core'] } } }),
  );
  await writeFile(
    join(oldState, 'session-metadata.json'),
    JSON.stringify({ version: 1, sessions: { [oldManagerSessionFile]: { archived: true, archivedAt: '2026-01-05T00:00:00Z' } } }),
  );
  await writeFile(
    join(oldState, 'rotation.json'),
    JSON.stringify({
      'task-1': {
        fact: { phase: 'waiting', revision: '1', since: 1700000000000 },
        file: oldTaskSessionFile,
        anchor: JSON.stringify([oldTaskWorktree, '2026-01-02T00:00:00Z', 'e1', '2026-01-02T00:01:00Z']),
      },
    }),
  );
  await writeFile(
    join(oldState, 'apps.json'),
    JSON.stringify({ version: 1, apps: [{ slug: 'demo', title: 'Demo', target: 'http://127.0.0.1:4000', workspacePath: oldTaskWorktree, createdAt: '2026-01-01', updatedAt: '2026-01-01' }] }),
  );
  await writeFile(
    join(oldState, 'app-gateways.json'),
    JSON.stringify({ version: 1, gateways: [{ caddyAdminUrl: 'http://127.0.0.1:2019', caddyListen: '127.0.0.1:8080', caddyServerName: 'pimote_apps' }] }),
  );
  await writeFile(
    join(oldState, 'static-host', 'task-1.json'),
    JSON.stringify({ version: 1, entries: [{ slug: 'report', folderPath: join(oldTaskWorktree, 'report'), cardMetadata: { title: 'Report' } }] }),
  );
  await writeFile(
    join(oldState, 'file-downloads', 'task-1.json'),
    JSON.stringify({ version: 1, downloads: [{ id: 'd1', sourcePath: join(oldTaskWorktree, 'out.zip'), workspaceRoot: oldTaskWorktree, filename: 'out.zip', sizeBytes: 12 }] }),
  );
  await writeFile(join(oldCache, 'attachments', 'a.png'), 'png');

  return {
    root,
    home,
    xdgConfig,
    xdgState,
    xdgCache,
    xdgData,
    agentDir,
    reposRoot,
    appRepo,
    hubRepo,
    taskId,
    serverUuid,
    headSha,
  };
}

function baseArgs(fixture, extra = []) {
  return [
    '--home',
    fixture.home,
    '--xdg-config-home',
    fixture.xdgConfig,
    '--xdg-state-home',
    fixture.xdgState,
    '--xdg-cache-home',
    fixture.xdgCache,
    '--xdg-data-home',
    fixture.xdgData,
    '--agent-dir',
    fixture.agentDir,
    ...extra,
  ];
}

test('end-to-end host, workspace, and transcript migration is dry-run safe, complete, and idempotent', async () => {
  const fixture = await createFixture();
  try {
    // 1. Audit discovers everything before migration.
    const beforeAudit = await auditHost(parseCommonArgs(baseArgs(fixture)));
    assert.equal(beforeAudit.directories.config.fromExists, true);
    assert.equal(beforeAudit.directories.state.fromExists, true);
    assert.equal(beforeAudit.tasks.nonArchived, 1);
    assert.equal(beforeAudit.transcripts.stateBoundSessionDirs.length, 2);
    assert.equal(beforeAudit.workspaces.hubsNeedingMigration.length, 1);
    assert.equal(beforeAudit.workspaces.reposWithOldRefs.length, 1);

    // 2. Dry-runs make zero mutations on disk.
    await migrateWorkspaces(parseCommonArgs(baseArgs(fixture), { commit: { flag: '--commit', type: 'boolean', default: false } }));
    await migrateHostState(
      parseCommonArgs(baseArgs(fixture), {
        mode: { flag: '--mode', type: 'string', default: 'move' },
        cleanCaddy: { flag: '--clean-caddy', type: 'boolean', default: false },
      }),
    );
    await migrateTranscripts(
      parseCommonArgs(baseArgs(fixture), {
        allTools: { flag: '--all-tools', type: 'boolean', default: false },
        pathsOnly: { flag: '--paths-only', type: 'boolean', default: false },
      }),
    );

    assert.equal(await exists(join(fixture.hubRepo, '.pimote-hub.json')), true);
    assert.equal(await exists(join(fixture.xdgConfig, 'apiary')), false);
    assert.equal(await exists(join(fixture.xdgState, 'apiary')), false);

    // 3. Apply workspace migration (with --commit).
    const wsRes = await migrateWorkspaces(
      parseCommonArgs(baseArgs(fixture, ['--apply', '--commit']), {
        commit: { flag: '--commit', type: 'boolean', default: false },
      }),
    );
    assert.equal(wsRes.hubs.length, 1);
    assert.equal(wsRes.refs.length, 1);
    assert.equal(await exists(join(fixture.hubRepo, '.apiary-hub.json')), true);
    assert.equal(await exists(join(fixture.hubRepo, '.pimote-hub.json')), false);
    const hubAgents = await readFile(join(fixture.hubRepo, 'AGENTS.md'), 'utf8');
    assert.match(hubAgents, /Custom user prose mentioning pimote stays untouched/);
    assert.match(hubAgents, /<!-- apiary:members \(managed block\) -->/);
    assert.equal(git(fixture.hubRepo, ['status', '--porcelain']), '');
    const migratedBaseline = JSON.parse(await readFile(join(fixture.hubRepo, '.git', 'info', 'apiary-generated-baseline.json'), 'utf8'));
    assert.ok('.apiary-hub.json' in migratedBaseline);
    assert.match(migratedBaseline['AGENTS.md'], /<!-- apiary:members \(managed block\) -->/);
    assert.equal(git(fixture.appRepo, ['rev-parse', `refs/apiary/archived/${fixture.taskId}/root`]), fixture.headSha);
    assert.equal(git(fixture.appRepo, ['for-each-ref', 'refs/pimote/']), '');

    // 4. Apply host state migration.
    const hostRes = await migrateHostState(
      parseCommonArgs(baseArgs(fixture, ['--apply']), {
        mode: { flag: '--mode', type: 'string', default: 'move' },
        cleanCaddy: { flag: '--clean-caddy', type: 'boolean', default: false },
      }),
    );
    assert.equal(hostRes.worktrees.length, 1);

    const newConfigDir = join(fixture.xdgConfig, 'apiary');
    const newStateDir = join(fixture.xdgState, 'apiary');
    const newCacheDir = join(fixture.xdgCache, 'apiary');
    const newTaskWorktree = join(newStateDir, 'tasks', 'worktrees', fixture.taskId);
    const newManagerDir = join(newStateDir, 'manager');

    assert.equal((await readFile(join(newStateDir, 'federation-id'), 'utf8')).trim(), fixture.serverUuid);
    const newConfig = JSON.parse(await readFile(join(newConfigDir, 'config.json'), 'utf8'));
    assert.equal(newConfig.managerRoot, newManagerDir);
    assert.equal(newConfig.appName, 'Apiary');
    assert.equal(newConfig.defaultTheme, 'apiary/dark');
    assert.equal(newConfig.vapidEmail, 'apiary@localhost');
    assert.equal(newConfig.apps.caddyServerName, 'apiary_apps');
    assert.deepEqual(newConfig.personaExtensions, [join(newConfigDir, 'extensions', 'custom.ts')]);

    const newEnv = await readFile(join(newConfigDir, 'env'), 'utf8');
    assert.match(newEnv, /^APIARY_PORT=3000$/m);
    assert.match(newEnv, new RegExp(`^APIARY_STATE_DIR=${newStateDir.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'm'));
    assert.match(newEnv, /^OTHER_VAR=keep$/m);

    const newTaskRecord = JSON.parse(await readFile(join(newStateDir, 'tasks', 'records', `${fixture.taskId}.json`), 'utf8'));
    assert.equal(newTaskRecord.path, newTaskWorktree);

    // Repaired git worktree works cleanly at its new path.
    assert.equal(git(newTaskWorktree, ['rev-parse', 'HEAD']), fixture.headSha);
    assert.match(git(fixture.appRepo, ['worktree', 'list', '--porcelain']), new RegExp(newTaskWorktree.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')));

    // 5. Apply transcript migration.
    const txRes = await migrateTranscripts(
      parseCommonArgs(baseArgs(fixture, ['--apply']), {
        allTools: { flag: '--all-tools', type: 'boolean', default: false },
        pathsOnly: { flag: '--paths-only', type: 'boolean', default: false },
      }),
    );
    assert.equal(txRes.dirRenames.length, 2);
    assert.equal(txRes.fileRewrites.length, 3);

    const newMgrSessionFile = join(fixture.agentDir, 'sessions', encodeSessionDirName(newManagerDir, fixture.home), '2026-01-01_mgr.jsonl');
    const newTaskSessionFile = join(fixture.agentDir, 'sessions', encodeSessionDirName(newTaskWorktree, fixture.home), '2026-01-02_task.jsonl');

    const mgrLines = (await readFile(newMgrSessionFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(mgrLines[0].cwd, newManagerDir);
    assert.equal(mgrLines[1].customType, 'apiary:session-message');
    assert.match(mgrLines[2].message.content[0].text, /\/apiary\/attachments\/a\.png/);
    assert.match(mgrLines[2].message.content[0].text, /keep prose about pimote intact/);

    const taskLines = (await readFile(newTaskSessionFile, 'utf8')).trim().split('\n').map((l) => JSON.parse(l));
    assert.equal(taskLines[0].cwd, newTaskWorktree);
    assert.equal(taskLines[0].parentSession, newMgrSessionFile);
    assert.equal(taskLines[1].customType, 'apiary-task-workspace');
    assert.equal(taskLines[2].customType, 'apiary:chat-post');
    assert.equal(taskLines[3].message.content[0].name, 'apiary_ask_manager');
    assert.equal(taskLines[4].message.toolName, 'apiary_ask_manager');

    // session-metadata.json and rotation.json keys match the renamed transcript paths!
    const meta = JSON.parse(await readFile(join(newStateDir, 'session-metadata.json'), 'utf8'));
    assert.ok(newMgrSessionFile in meta.sessions);
    const rotation = JSON.parse(await readFile(join(newStateDir, 'rotation.json'), 'utf8'));
    assert.equal(rotation['task-1'].file, newTaskSessionFile);
    assert.equal(JSON.parse(rotation['task-1'].anchor)[0], newTaskWorktree);
    assert.equal(await exists(join(newCacheDir, 'attachments', 'a.png')), true);

    // 6. Post-migration audit and idempotency check.
    const afterAudit = await auditHost(parseCommonArgs(baseArgs(fixture)));
    assert.equal(afterAudit.directories.config.fromExists, false);
    assert.equal(afterAudit.directories.config.toExists, true);
    assert.equal(afterAudit.directories.state.toExists, true);
    assert.equal(afterAudit.transcripts.stateBoundSessionDirs.length, 0);
    assert.equal(afterAudit.workspaces.hubsNeedingMigration.length, 0);
    assert.equal(afterAudit.workspaces.reposWithOldRefs.length, 0);

    const wsAgain = await migrateWorkspaces(
      parseCommonArgs(baseArgs(fixture, ['--apply']), { commit: { flag: '--commit', type: 'boolean', default: false } }),
    );
    const hostAgain = await migrateHostState(
      parseCommonArgs(baseArgs(fixture, ['--apply']), {
        mode: { flag: '--mode', type: 'string', default: 'move' },
        cleanCaddy: { flag: '--clean-caddy', type: 'boolean', default: false },
      }),
    );
    const txAgain = await migrateTranscripts(
      parseCommonArgs(baseArgs(fixture, ['--apply']), {
        allTools: { flag: '--all-tools', type: 'boolean', default: false },
        pathsOnly: { flag: '--paths-only', type: 'boolean', default: false },
      }),
    );
    assert.equal(wsAgain.hubs.length, 0);
    assert.equal(wsAgain.refs.length, 0);
    assert.equal(hostAgain.files.length, 0);
    assert.equal(txAgain.dirRenames.length, 0);
    assert.equal(txAgain.fileRewrites.length, 0);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('inspect-service preserves custom flags, port, and env files for Bun portable apiary.service', async () => {
  const fixture = await createFixture();
  try {
    const unitDir = join(fixture.xdgConfig, 'systemd', 'user');
    await mkdir(unitDir, { recursive: true });
    const unitFile = join(unitDir, 'pimote.service');
    const oldEnvFile = join(fixture.xdgConfig, 'pimote', 'env');
    await writeFile(
      unitFile,
      [
        '[Unit]',
        'Description=pimote server (installed package)',
        '[Service]',
        'Type=simple',
        `ExecStart=/usr/bin/node ${join(fixture.xdgData, 'pimote/current/node_modules/@pimote/pimote/bin/pimote.js')} start --port 4123 --loopback`,
        `Environment=PIMOTE_STATE_DIR=${join(fixture.xdgState, 'pimote')}`,
        `EnvironmentFile=-${oldEnvFile}`,
        'Restart=always',
        'RestartSec=5',
      ].join('\n') + '\n',
    );

    const info = await inspectService(
      parseCommonArgs(baseArgs(fixture, ['--unit-file', unitFile]), {
        unitFile: { flag: '--unit-file', type: 'string', default: undefined },
        portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
      }),
    );

    assert.deepEqual(info.flags, ['--port', '4123', '--loopback']);
    assert.equal(info.endpoint.port, 4123);
    assert.equal(info.endpoint.loopback, true);
    assert.match(info.generatedUnit, /ExecStart=.*\/apiary\/portable\/apiary --server --port 4123 --loopback/);
    assert.match(info.generatedUnit, new RegExp(`EnvironmentFile=-${join(fixture.xdgConfig, 'apiary', 'env').replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(info.generatedUnit, /Environment=APIARY_STATE_DIR=.*\/apiary/);
    assert.match(info.generatedUnit, /Restart=always/);
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('stage-portable verifies Ed25519 signature and SHA-256 before extracting Bun portable bundle', async () => {
  const fixture = await createFixture();
  try {
    const target = detectTarget();
    const archiveName = `apiary-${target}.tar.gz`;
    const bundleSrc = join(fixture.root, 'bundle-src');
    await mkdir(bundleSrc, { recursive: true });
    await writeFile(join(bundleSrc, 'apiary'), '#!/bin/sh\necho apiary-portable\n', { mode: 0o755 });
    const archivePath = join(fixture.root, archiveName);
    execFileSync('tar', ['-czf', archivePath, '-C', bundleSrc, 'apiary']);

    const archiveBytes = await readFile(archivePath);
    const sha256 = createHash('sha256').update(archiveBytes).digest('hex');
    const { size } = await stat(archivePath);

    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const pubkeyFile = join(fixture.root, 'pinned.pub');
    await writeFile(pubkeyFile, publicKey.export({ type: 'spki', format: 'pem' }));

    const manifestBytes = Buffer.from(
      JSON.stringify({
        schema: 1,
        version: '1.0.0',
        channel: 'latest',
        assets: [{ target, name: archiveName, size, sha256 }],
      }),
    );
    const sigBytes = cryptoSign(null, manifestBytes, privateKey);
    const releaseJson = join(fixture.root, 'release.json');
    const releaseSig = join(fixture.root, 'release.json.sig');
    await writeFile(releaseJson, manifestBytes);
    await writeFile(releaseSig, sigBytes);

    const staged = await stagePortable(
      parseCommonArgs(
        baseArgs(fixture, [
          '--release-json',
          releaseJson,
          '--release-sig',
          releaseSig,
          '--archive',
          archivePath,
          '--pubkey-file',
          pubkeyFile,
          '--apply',
        ]),
        {
          releaseJson: { flag: '--release-json', type: 'string', default: undefined },
          releaseSig: { flag: '--release-sig', type: 'string', default: undefined },
          archive: { flag: '--archive', type: 'string', default: undefined },
          pubkeyFile: { flag: '--pubkey-file', type: 'string', default: undefined },
          target: { flag: '--target', type: 'string', default: undefined },
          portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
        },
      ),
    );
    assert.equal(staged.applied, true);
    assert.equal(staged.version, '1.0.0');
    assert.equal(await exists(staged.launcher), true);

    // Tampered manifest must be rejected.
    await writeFile(releaseJson, Buffer.from(manifestBytes.toString('utf8').replace('1.0.0', '1.0.1')));
    await assert.rejects(
      () =>
        stagePortable(
          parseCommonArgs(
            baseArgs(fixture, [
              '--release-json',
              releaseJson,
              '--release-sig',
              releaseSig,
              '--archive',
              archivePath,
              '--pubkey-file',
              pubkeyFile,
            ]),
            {
              releaseJson: { flag: '--release-json', type: 'string', default: undefined },
              releaseSig: { flag: '--release-sig', type: 'string', default: undefined },
              archive: { flag: '--archive', type: 'string', default: undefined },
              pubkeyFile: { flag: '--pubkey-file', type: 'string', default: undefined },
              target: { flag: '--target', type: 'string', default: undefined },
              portableDir: { flag: '--portable-dir', type: 'string', default: undefined },
            },
          ),
        ),
      /Ed25519 signature verification failed/,
    );
  } finally {
    await rm(fixture.root, { recursive: true, force: true });
  }
});

test('cutover-runner succeeds against healthy endpoint and automatically rolls back on health failure', async () => {
  // 1. Happy path with healthy loopback /health server.
  const okFixture = await createFixture();
  const server = createServer((req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const { port } = server.address();

  try {
    const okOutcome = await runCutoverPlan({
      portableDir: join(okFixture.xdgData, 'apiary', 'portable'),
      healthUrl: `http://127.0.0.1:${port}/health`,
      healthTimeoutSeconds: 5,
      cleanCaddy: false,
      commitHubs: false,
      allTools: false,
      skipWorkspaces: false,
      skipSystemd: true,
      home: okFixture.home,
      xdgConfigHome: okFixture.xdgConfig,
      xdgStateHome: okFixture.xdgState,
      xdgCacheHome: okFixture.xdgCache,
      xdgDataHome: okFixture.xdgData,
      agentDir: okFixture.agentDir,
      roots: [okFixture.reposRoot],
    });
    assert.equal(okOutcome.status, 'succeeded');
    assert.equal(await exists(join(okFixture.xdgState, 'apiary', 'migration-outcome.json')), true);
    assert.equal(await exists(join(okFixture.hubRepo, '.apiary-hub.json')), true);
  } finally {
    server.close();
    await rm(okFixture.root, { recursive: true, force: true });
  }

  // 2. Failing health check triggers full automatic rollback back to Pimote.
  const failFixture = await createFixture();
  const badServer = createServer((_req, res) => {
    res.writeHead(503, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'error' }));
  });
  await new Promise((resolveListen) => badServer.listen(0, '127.0.0.1', resolveListen));
  const badPort = badServer.address().port;

  try {
    const failOutcome = await runCutoverPlan({
      portableDir: join(failFixture.xdgData, 'apiary', 'portable'),
      healthUrl: `http://127.0.0.1:${badPort}/health`,
      healthTimeoutSeconds: 1,
      cleanCaddy: false,
      commitHubs: false,
      allTools: false,
      skipWorkspaces: false,
      skipSystemd: true,
      home: failFixture.home,
      xdgConfigHome: failFixture.xdgConfig,
      xdgStateHome: failFixture.xdgState,
      xdgCacheHome: failFixture.xdgCache,
      xdgDataHome: failFixture.xdgData,
      agentDir: failFixture.agentDir,
      roots: [failFixture.reposRoot],
    });
    assert.equal(failOutcome.status, 'rolled_back');
    assert.deepEqual(failOutcome.rollbackErrors, []);
    assert.equal(await exists(join(failFixture.xdgConfig, 'pimote', 'config.json')), true);
    assert.equal(await exists(join(failFixture.xdgConfig, 'apiary')), false);
    assert.equal(await exists(join(failFixture.hubRepo, '.pimote-hub.json')), true);
    assert.equal(await exists(join(failFixture.hubRepo, '.apiary-hub.json')), false);
    assert.equal(git(failFixture.appRepo, ['rev-parse', `refs/pimote/archived/${failFixture.taskId}/root`]), failFixture.headSha);
    assert.equal(git(failFixture.appRepo, ['for-each-ref', 'refs/apiary/']), '');
    const restoredWorktree = join(failFixture.xdgState, 'pimote', 'tasks', 'worktrees', failFixture.taskId);
    assert.equal(git(restoredWorktree, ['rev-parse', 'HEAD']), failFixture.headSha);
    assert.equal(await exists(join(failFixture.xdgState, 'pimote', 'migration-outcome.json')), true);
  } finally {
    badServer.close();
    await rm(failFixture.root, { recursive: true, force: true });
  }
});
