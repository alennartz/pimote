import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { openStores } from './stores.mjs';

async function optional(read, fallback) {
  try {
    return await read();
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return fallback;
  }
}

// The stores offer point lookups but no listing of historical addresses.
const document = (path) => optional(async () => JSON.parse(await readFile(path, 'utf8')), {});
async function owners(dir) {
  const files = await optional(() => readdir(dir), []);
  return files
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => name.slice(0, -5));
}

function normalizePark(park) {
  if (!park?.sessionIds) {
    return park;
  }
  const { kind, sessionIds, ...fields } = park;
  return { ...fields, kind: kind === 'sessions' ? 'conversations' : kind, conversationIds: sessionIds };
}

// Project the legacy per-user schedules into the expected shared park before
// comparing them with the actual schedules served by the upgraded store.
function schedules(profiles, users, idKey, before) {
  const shared = new Map();
  const personal = new Map();
  for (const user of users) {
    const rows = new Map();
    personal.set(user, rows);
    for (const row of profiles.schedule(user)) {
      const id = row[idKey];
      rows.set(id, row);
      if (before && row.park && (!shared.has(id) || (row.followUp && !shared.get(id).followUp))) {
        shared.set(id, { user, followUp: row.followUp, park: normalizePark(row.park) });
      }
    }
  }
  const result = [];
  for (const user of users) {
    for (const ref of profiles.get(user)) {
      const id = ref[idKey];
      const row = personal.get(user).get(id);
      const park = before ? shared.get(id)?.park : row?.park;
      const followUp = before && shared.get(id)?.user !== user ? undefined : row?.followUp;
      if (!ref.archived && (park || row?.locked || followUp)) {
        result.push({ user, id, park, followUp, locked: !!row?.locked, dispatched: !!row?.dispatched });
      }
    }
  }
  return result;
}

async function inventory(root, stage) {
  const { paths, source, profiles, metadata, apps, federation, federationPath, reports, downloads } = await openStores(root, stage);
  const before = stage === 'before';
  const idKey = before ? 'sessionId' : 'conversationId';
  const users = profiles
    .summaries()
    .map(({ name }) => name)
    .sort();
  const history = (await document(paths.PIMOTE_USER_PROFILES_PATH)).users;
  const result = {
    users,
    refs: users.flatMap((user) => profiles.get(user).map((ref) => ({ user, id: ref[idKey], workspacePath: ref.workspacePath }))),
    selection: users.map((user) => ({ user, id: profiles.selection(user) })),
    order: users.map((user) => ({ user, order: profiles.order(user), version: profiles.orderVersion(user) })),
    schedule: schedules(profiles, users, idKey, before),
    preferences: users.map((user) => ({
      user,
      theme: profiles.selectedTheme(user),
      autoAdvance: profiles.autoAdvance(user),
      delaySeconds: profiles.advanceDelay(user),
      parkMinutes: profiles.parkMinutes(user),
      queuePriorityPosition: profiles.queuePriorityPosition(user),
      transcriptWidth: profiles.transcriptWidth(user),
      costBands: profiles.costBands(user),
    })),
    pending: users.flatMap((user) => profiles.notificationState(user).pending.map(({ [idKey]: id, ...item }) => ({ user, id, ...item }))),
    participation: [],
    archive: [],
    federation: [],
    reports: [],
    downloads: [],
  };
  for (const user of users) {
    for (const id of Object.keys(history[user].participation ?? {}).sort()) {
      const anchor = profiles.participationAnchor(user, id);
      if (anchor) {
        result.participation.push({ user, id, anchor });
      }
    }
  }

  const old = await document(join(paths.PIMOTE_STATE_DIR, 'session-metadata.json'));
  const current = await document(join(paths.PIMOTE_STATE_DIR, 'conversation-metadata.json'));
  for (const path of Object.keys({ ...old.sessions, ...current.conversations }).sort()) {
    if (metadata.isArchived(path)) {
      result.archive.push({ path, archivedAt: metadata.get(path).archivedAt });
    }
  }

  const stored = await document(federationPath);
  for (const user of Object.keys(stored).sort()) {
    // No active origins: don't change membership. A fresh profile alone takes the supplied initial selection.
    const fallback = 'unrestored';
    const members = new Set([...stored[user].order, fallback]);
    const projected = federation.project(user, new Set(), members, fallback);
    const selection = before ? projected.selectedSessionId : projected.selectedConversationId;
    if (selection !== fallback) {
      result.federation.push({ user, selection, order: projected.order.filter((id) => id !== fallback), version: projected.orderVersion });
    }
  }

  const creator = before ? 'createdBySessionId' : 'createdByConversationId';
  result.apps = (await apps.read()).apps.map(({ [creator]: createdBy, ...app }) => ({ ...app, createdBy }));
  const { loadConfig } = await source('config');
  const config = await loadConfig();
  result.config = { doneCriteria: (before ? config.sessionDoneCriteria : config.conversationDoneCriteria) ?? null };
  for (const id of await owners(paths.PIMOTE_STATIC_HOST_DIR)) {
    const file = await reports.read(id);
    for (const entry of file?.entries ?? []) {
      result.reports.push({ id, ...entry });
    }
  }
  for (const owner of await owners(paths.PIMOTE_FILE_DOWNLOAD_DIR)) {
    await downloads.activate(owner, () => {});
    const { downloads: entries } = await document(join(paths.PIMOTE_FILE_DOWNLOAD_DIR, `${owner}.json`));
    for (const item of downloads.snapshot(owner)) {
      const { workspaceRoot, sourcePath } = entries.find(({ id }) => id === item.id);
      result.downloads.push({ owner, workspaceRoot, sourcePath, ...item });
    }
  }
  return result;
}

try {
  const result = await inventory(...process.argv.slice(2));
  process.stdout.write(JSON.stringify(result));
} catch {
  console.error('Could not read the isolated upgrade inventory');
  process.exitCode = 1;
}
