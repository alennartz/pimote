import { createHash, randomUUID } from 'node:crypto';
import { link, lstat, readdir, unlink } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { resolveCwdCheckout, sameCheckout } from '../server/dist/conversation-change-history/git.js';
import { rootRefComponent, rootStorageName } from '../server/dist/conversation-change-history/log.js';
import { runRecorderGit } from '../server/dist/git-process.js';
import { backup, directory, readOptional, syncDirectory } from './files.mjs';

async function hasDirectory(path) {
  try {
    if (!(await lstat(path)).isDirectory()) {
      throw new Error(`Unsafe history directory: ${path}`);
    }
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') {
      return false;
    }
    throw error;
  }
}

function renameId(record, from, to) {
  if (typeof record[from] !== 'string' || !record[from] || (Object.hasOwn(record, to) && record[from] !== record[to])) {
    throw new Error(`Missing or conflicting history ${from}`);
  }
  record[to] = record[from];
  delete record[from];
}

function convert(text) {
  // The recorder only commits newline-terminated records. Keep any torn tail in the backup.
  const lines = text.split('\n');
  lines.pop();
  const records = lines.filter(Boolean).map((line) => JSON.parse(line));
  const root = records[0];
  if (root?.type !== 'scope' || !root.location) {
    throw new Error('Invalid history scope');
  }
  renameId(root, 'rootSessionId', 'rootConversationId');
  const stores = new Map();
  const points = new Map();
  for (const record of records) {
    if (record.version !== 1) {
      throw new Error('Unknown history version');
    }
    if (record === root || record.type === 'timeline') {
      const id = record === root ? 'root' : record.historyId;
      if (!Array.isArray(record.scope) || (!record.scope.length && record !== root) || typeof id !== 'string' || points.has(id)) {
        throw new Error('Invalid history timeline');
      }
      if (record.scope.length) {
        points.set(id, 0);
      }
      for (const checkout of record.scope) {
        const key = JSON.stringify([checkout.commonGitDir, checkout.identity.commonGitDir]);
        if (!stores.has(key)) {
          stores.set(key, []);
        }
        stores.get(key).push(checkout);
      }
    } else if (record.type === 'point') {
      const id = record.historyId ?? 'root';
      if (!points.has(id) || record.point.id !== points.get(id) + 1) {
        throw new Error('Invalid history point');
      }
      points.set(id, record.point.id);
      if (record.point.source !== null) {
        renameId(record.point.source, 'sessionId', 'conversationId');
      }
    } else if (record.type === 'child' && Object.hasOwn(record.association, 'target')) {
      renameId(record.association, 'sessionId', 'conversationId');
    } else if (record.type === 'released' && typeof record.storageId === 'string') {
      stores.delete(record.storageId);
    } else {
      throw new Error('Invalid history record');
    }
  }
  return { id: root.rootConversationId, stores, converted: records.map((record) => `${JSON.stringify(record)}\n`).join('') };
}

function storageNames(id) {
  const legacy = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(id) ? id : `%${Buffer.from(id, 'utf16le').toString('base64url')}`;
  const hashed = `~${createHash('sha256').update(id, 'utf16le').digest('hex')}`;
  const names = new Set([`${rootStorageName(id)}.jsonl`, `${hashed}.jsonl`]);
  if (Buffer.byteLength(legacy) <= 249) {
    names.add(`${legacy}.jsonl`);
  }
  return names;
}

async function verifiedCheckout(checkouts, cache = new Map()) {
  for (const checkout of checkouts) {
    const path = checkout.checkoutPath;
    if (!isAbsolute(path)) {
      throw new Error('Invalid history checkout');
    }
    if (!cache.has(path)) {
      cache.set(path, await resolveCwdCheckout(path));
    }
    const current = cache.get(path);
    if (current.kind === 'found' && sameCheckout(checkout, current.value)) {
      return checkout;
    }
  }
}

function ownerOid(text, length) {
  return createHash(length === 40 ? 'sha1' : 'sha256')
    .update(`blob ${Buffer.byteLength(text)}\0${text}`)
    .digest('hex');
}

async function looseRefs(dir, prefix) {
  let path = dir;
  for (const part of prefix.split('/')) {
    path = join(path, part);
    if (!(await hasDirectory(path))) {
      return [];
    }
  }
  const refs = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.name === 'trees' && entry.isDirectory()) {
      for (const tree of await readdir(join(path, 'trees'), { withFileTypes: true })) {
        if (!tree.isFile()) {
          throw new Error('Unsafe history tree ref');
        }
        refs.push(`${prefix}/trees/${tree.name}`);
      }
    } else if (entry.name === 'owner' && entry.isFile()) {
      refs.push(`${prefix}/owner`);
    } else {
      throw new Error('Unsafe history ref');
    }
  }
  return refs;
}

async function migrateRefs(checkout, id, { apply, backupDir }) {
  const dir = checkout.commonGitDir;
  const git = (args, input) =>
    runRecorderGit(dir, ['--no-replace-objects', '-c', 'protocol.allow=never', ...args], {
      gitDir: dir,
      objectDirectory: join(dir, 'objects'),
      isolateEnvironment: true,
      disableHooks: true,
      rejectStderr: true,
      input,
    });
  const component = rootRefComponent(id);
  const from = `refs/pimote/session-history-v2/${component}`;
  const to = `refs/pimote/conversation-history-v2/${component}`;
  const oldOwner = JSON.stringify({ version: 1, rootSessionId: id });
  const newOwner = JSON.stringify({ version: 1, rootConversationId: id });
  const loose = [...(await looseRefs(dir, from)), ...(await looseRefs(dir, to))];
  const output = await git(['for-each-ref', '--ignore-case', '--format=%(refname) %(objectname) %(objecttype) %(symref)', from, to]);
  const refs = new Map();
  for (const line of output.toString().split('\n').filter(Boolean)) {
    const [name, oid, type, symbolic] = line.split(' ');
    const prefix = name.startsWith(`${from}/`) ? from : to;
    if (symbolic || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(oid)) {
      throw new Error('Invalid or symbolic history ref');
    }
    if (name === `${prefix}/owner`) {
      if (type !== 'blob' || oid !== ownerOid(prefix === from ? oldOwner : newOwner, oid.length)) {
        throw new Error('History ref owner mismatch');
      }
    } else if (type !== 'tree' || name !== `${prefix}/trees/${oid}`) {
      throw new Error('Unexpected history ref');
    }
    refs.set(name, oid);
  }
  // Git omits dangling symrefs from for-each-ref.
  if (loose.some((name) => !refs.has(name))) {
    throw new Error('Unresolved history ref');
  }
  for (const prefix of [from, to]) {
    if (!refs.has(`${prefix}/owner`) && [...refs.keys()].some((name) => name.startsWith(`${prefix}/`))) {
      throw new Error('Missing history ref owner');
    }
  }
  if (!refs.has(`${from}/owner`)) {
    return false;
  }
  if (!apply) {
    return true;
  }

  const commands = [];
  const undo = [];
  for (const [name, oid] of refs) {
    if (!name.startsWith(`${from}/`)) {
      continue;
    }
    const dest = to + name.slice(from.length);
    const next = name === `${from}/owner` ? ownerOid(newOwner, oid.length) : oid;
    const exists = refs.has(dest);
    commands.push(`${exists ? 'verify' : 'create'} ${dest} ${next}`, `delete ${name} ${oid}`);
    undo.push(`create ${name} ${oid}`, `${exists ? 'verify' : 'delete'} ${dest} ${next}`);
  }
  const rollback = { checkout, oldOwner, updateRefNoDerefStdin: `${undo.join('\n')}\n` };
  await backup(join(backupDir, 'history-refs', `${randomUUID()}.json`), JSON.stringify(rollback));
  if (!(await verifiedCheckout([checkout])) || !(await hasDirectory(join(dir, 'objects')))) {
    throw new Error('History storage changed');
  }
  await git(['hash-object', '-w', '--stdin'], Buffer.from(newOwner));
  await git(['update-ref', '--no-deref', '--stdin'], Buffer.from(`${commands.join('\n')}\n`));
  return true;
}

async function publish(dir, name, text) {
  const temp = join(dir, `.${randomUUID()}.tmp`);
  await backup(temp, text);
  try {
    await link(temp, join(dir, name));
  } finally {
    await unlink(temp);
  }
  await syncDirectory(dir);
}

export async function changeHistory({ stateDir, apply, backupDir, report }) {
  const source = join(stateDir, 'session-change-history');
  const target = join(stateDir, 'conversation-change-history');
  const retries = join(stateDir, 'migrations', 'deferred-change-history');
  const legacy = (await hasDirectory(source)) ? await readdir(source) : [];
  const deferredFiles = (await hasDirectory(join(stateDir, 'migrations'))) && (await hasDirectory(retries)) ? await readdir(retries) : [];
  if (legacy.length) {
    await hasDirectory(target);
  }
  const roots = new Set();
  const discovered = new Map();
  let refMoves = 0;
  let pending = 0;
  let deferred = 0;
  for (const name of new Set([...legacy, ...deferredFiles])) {
    if (!name.endsWith('.jsonl')) {
      continue;
    }
    const original = await readOptional(join(source, name));
    const retry = await readOptional(join(retries, name));
    if (original !== undefined && retry !== undefined && original !== retry) {
      throw new Error('Conflicting deferred history');
    }
    let log;
    try {
      log = convert(original ?? retry);
    } catch (error) {
      throw new Error(`Cannot migrate ${name}: ${error instanceof SyntaxError ? 'Invalid JSON history' : error.message}`, { cause: error });
    }
    const { id, converted, stores } = log;
    const names = storageNames(id);
    if (!names.has(name) || roots.has(id)) {
      throw new Error(`Ambiguous history storage: ${name}`);
    }
    roots.add(id);
    let exists = false;
    if (original !== undefined) {
      for (const alias of names) {
        const current = await readOptional(join(target, alias));
        if (current === undefined) {
          continue;
        }
        if (alias !== name || current !== converted) {
          throw new Error(`Conflicting conversation history: ${name}`);
        }
        exists = true;
      }
      if (apply) {
        await backup(join(backupDir, 'session-change-history', name), original);
      }
    }
    let unavailable = false;
    const before = refMoves;
    for (const checkouts of stores.values()) {
      const verified = await verifiedCheckout(checkouts, discovered);
      if (!verified) {
        unavailable = true;
      } else if (await migrateRefs(verified, id, { apply, backupDir })) {
        refMoves++;
      }
    }
    if (unavailable) {
      deferred++;
    }
    if (original !== undefined || refMoves !== before || !unavailable) {
      pending++;
    }
    if (!apply) {
      continue;
    }
    if (original !== undefined) {
      if (unavailable && retry === undefined) {
        await directory(retries);
        await link(join(backupDir, 'session-change-history', name), join(retries, name));
        await syncDirectory(retries);
      }
      if (!exists) {
        await publish(target, name, converted);
      }
      if ((await readOptional(join(source, name))) !== original) {
        throw new Error('History changed during migration');
      }
      await unlink(join(source, name));
      await syncDirectory(source);
    }
    if (retry !== undefined && !unavailable) {
      await unlink(join(retries, name));
      await syncDirectory(retries);
    }
  }
  if (refMoves) {
    report(`Git history namespaces: ${refMoves}`);
  }
  return { pending, deferred };
}
