import { unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { backup, readOptional, syncDirectory, writeAtomic } from './files.mjs';

function requireShape(valid, label) {
  if (!valid) {
    throw new Error(`Invalid ${label}`);
  }
}

function record(value, label) {
  requireShape(value && typeof value === 'object' && !Array.isArray(value), label);
  return value;
}

function parse(text) {
  try {
    return record(JSON.parse(text), 'document');
  } catch {
    throw new Error('Expected a JSON object');
  }
}

// Only rename schema fields, never keys in a username, ID or workspace map.
function move(row, from, to) {
  if (!Object.hasOwn(row, from)) {
    return;
  }
  if (Object.hasOwn(row, to) && !isDeepStrictEqual(row[from], row[to])) {
    throw new Error(`Conflicting ${from} and ${to}`);
  }
  row[to] = row[from];
  delete row[from];
}

function selection(profile) {
  record(profile, 'profile');
  move(profile, 'selectedSessionId', 'selectedConversationId');
  requireShape(profile.selectedConversationId === undefined || profile.selectedConversationId === null || typeof profile.selectedConversationId === 'string', 'selection');
}

function profiles(doc) {
  for (const profile of Object.values(record(doc.users, 'users'))) {
    selection(profile);
    move(profile, 'sessions', 'conversations');
    for (const key of ['conversations', 'views', 'pending', 'schedule']) {
      if (key !== 'conversations' && !Object.hasOwn(profile, key)) {
        continue;
      }
      requireShape(Array.isArray(profile[key]), key);
      for (const row of profile[key]) {
        record(row, key);
        move(row, 'sessionId', 'conversationId');
        requireShape(typeof row.conversationId === 'string', `${key} ID`);
        if (key === 'conversations' || key === 'views') {
          move(row, 'folderPath', 'workspacePath');
          requireShape(typeof row.workspacePath === 'string', 'workspace path');
        }
        if (key === 'views') {
          move(row, 'rootSessionId', 'rootConversationId');
          requireShape(typeof row.rootConversationId === 'string', 'root ID');
        }
        if (key === 'schedule' && row.park) {
          const park = record(row.park, 'parking condition');
          if (park.kind === 'sessions') {
            park.kind = 'conversations';
          }
          move(park, 'sessionIds', 'conversationIds');
          if (park.kind === 'mixed' || park.kind === 'conversations') {
            requireShape(Array.isArray(park.conversationIds) && park.conversationIds.every((id) => typeof id === 'string'), 'parking dependencies');
          }
        }
      }
    }
  }
}

function metadata(doc) {
  move(doc, 'sessions', 'conversations');
  for (const entry of Object.values(record(doc.conversations, 'archive map'))) {
    record(entry, 'archive entry');
    if (!Object.hasOwn(entry, 'archived')) {
      entry.archived = false;
    }
    requireShape(typeof entry.archived === 'boolean' && (entry.archivedAt === undefined || typeof entry.archivedAt === 'string'), 'archive flag');
  }
}

const files = [
  { name: 'user-profiles.json', convert: profiles },
  { name: 'session-metadata.json', target: 'conversation-metadata.json', convert: metadata },
  { name: 'federation-profiles.json', convert: (doc) => Object.values(doc).forEach(selection) },
  {
    name: 'apps.json',
    convert(doc) {
      requireShape(Array.isArray(doc.apps), 'Apps catalog');
      for (const app of doc.apps) {
        move(record(app, 'App'), 'createdBySessionId', 'createdByConversationId');
      }
    },
  },
  { name: 'config.json', config: true, convert: (doc) => move(doc, 'sessionDoneCriteria', 'conversationDoneCriteria') },
];

export async function conversations({ configDir, stateDir, backupDir, apply, report }) {
  const changes = [];
  for (const { name, target, config, convert } of files) {
    const dir = config ? configDir : stateDir;
    const source = join(dir, name);
    const destination = join(dir, target ?? name);
    const original = await readOptional(source);
    if (original === undefined) {
      continue;
    }
    try {
      const doc = parse(original);
      if (name === 'user-profiles.json' && doc.version === 2) {
        continue;
      }
      if (!config && name !== 'federation-profiles.json' && doc.version !== undefined && doc.version !== 1) {
        throw new Error('Unsupported document version');
      }
      const previous = JSON.stringify(doc);
      convert(doc);
      if (!target && previous === JSON.stringify(doc)) {
        continue;
      }
      const existing = target && (await readOptional(destination));
      // A crash can leave the published destination alongside the old source.
      if (existing !== undefined && !isDeepStrictEqual(parse(existing), doc)) {
        throw new Error(`${target} already exists with different data`);
      }
      changes.push({ name, dir, source, destination, original, existing, text: JSON.stringify(doc, null, 2) + '\n' });
      report(target ? `${name} → ${target}` : name);
    } catch (error) {
      throw new Error(`${name}: ${error.message}`, { cause: error });
    }
  }
  if (apply) {
    for (const { name, original } of changes) {
      await backup(join(backupDir, name), original);
    }
    for (const { name, dir, source, destination, original, existing, text } of changes) {
      if ((await readOptional(source)) !== original || (source !== destination && (await readOptional(destination)) !== existing)) {
        throw new Error(`${name} changed during migration`);
      }
      if (existing === undefined) {
        await writeAtomic(destination, text);
      }
      if (source !== destination) {
        await unlink(source);
        await syncDirectory(dir);
      }
    }
  }
  return { pending: changes.length, deferred: 0 };
}
