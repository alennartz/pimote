import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { openStores } from './stores.mjs';

async function seed(root, workspacePath, id, archivedId, archivedFile, secondId) {
  if (![id, archivedId, secondId].every((key) => /^[a-f\d-]{36}$/i.test(key)) || new Set([id, archivedId, secondId]).size !== 3) {
    throw new Error('Expected three distinct Pi IDs');
  }
  const { source, paths, profiles, metadata, federation, apps, reports, downloads } = await openStores(root, 'before', [workspacePath, archivedFile]);
  const config = JSON.parse(await readFile(paths.PIMOTE_CONFIG_PATH, 'utf8'));
  config.sessionDoneCriteria = 'Mark the assignment done after the release notes have been reviewed.';
  await writeFile(paths.PIMOTE_CONFIG_PATH, JSON.stringify(config));
  await metadata.setArchived(archivedFile, true);

  const ref = { sessionId: id, workspacePath };
  await profiles.link('Alice', ref);
  await profiles.link('Bob', ref, true);
  await profiles.link('Alice', { sessionId: secondId, workspacePath });
  await profiles.scheduleSession('Alice', { sessionId: id, locked: true });
  await profiles.scheduleSession('Alice', { sessionId: secondId, park: { kind: 'manual' } });
  const draft = randomUUID();
  await profiles.linkFollowUp('Alice', { sessionId: draft, workspacePath }, id, 'Check the published release notes.');
  await profiles.reorder('Alice', [secondId, id, draft], profiles.orderVersion('Alice'));
  await profiles.select('Alice', id);
  await profiles.setSelectedThemeStrict('Alice', 'pimote/light');
  await profiles.setRotationPreferences('Alice', {
    autoAdvance: false,
    delaySeconds: 8,
    parkMinutes: 120,
    queuePriorityPosition: 'top',
    transcriptWidth: { pixels: 960, fullWidth: false },
    costBands: [2, 4, 8, 20],
  });
  profiles.recordNotification({ sessionId: secondId, reason: 'idle' });
  await profiles.recordParticipation('Alice', id, 'ac760d45');

  const { serverId } = await source('federation/config');
  const { qualifyId } = await source('federation/identity');
  const local = serverId(paths.PIMOTE_STATE_DIR);
  const remote = randomUUID();
  const here = qualifyId(local, id);
  const there = qualifyId(remote, randomUUID());
  federation.project('Alice', new Set([local, remote]), new Set([here, there]), there);
  await federation.reorder('Alice', [there, here], 0, () => {});

  const now = new Date().toISOString();
  await apps.write({
    version: 1,
    apps: [{ slug: 'release', title: 'Release board', target: 'http://127.0.0.1:4180', createdBySessionId: id, workspacePath, createdAt: now, updatedAt: now }],
  });
  const folderPath = await mkdtemp(join(process.env.HOME, 'report-'));
  const path = join(folderPath, 'index.html');
  await writeFile(path, '<!doctype html><title>Release notes</title><p>Ready for review.</p>');
  await reports.write(id, { version: 1, entries: [{ slug: 'release-notes', folderPath, cardMetadata: { title: 'Release notes', tag: 'Review', color: 'accent' } }] });
  await downloads.offer({ sessionId: id, workspaceRoot: workspacePath, path });
}

try {
  await seed(...process.argv.slice(2));
} catch {
  console.error('Could not seed the isolated upgrade fixture');
  process.exitCode = 1;
}
