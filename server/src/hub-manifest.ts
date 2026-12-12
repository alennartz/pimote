import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, realpath, symlink, unlink, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parsePersonaFrontMatter } from './workspace-model/marker.js';
import { runWorkspaceGit } from './git-process.js';
import { injectMemberLine, removeMemberLine, seededMemberLine } from './hub-agents-md.js';
import { defaultWorktreeGitRunner, HubWorktrees } from './hub-worktrees.js';
import { readHead } from './task-git.js';

export const HUB_MARKER_FILE = '.pimote-hub.json';
const GENERATED = [HUB_MARKER_FILE, 'AGENTS.md', '.gitignore'];
const WORKTREE_MARKER = '{"memberRepresentation":"worktree"}';

type Member = { name: string; source: string };

function absent(error: unknown): undefined {
  if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT') {
    return undefined;
  }
  throw error;
}

export function checkHubMemberName(name: string): void {
  if (!name || name === '.' || name === '..' || /[/\\\r\n\0]/.test(name) || ['.git', 'memory.md', ...GENERATED].includes(name)) {
    throw new Error(`Reserved member name: ${name}`);
  }
}

function parseManifest(primary: string, value: unknown): Array<Member> {
  const invalid = new Error(`Invalid primary hub manifest: ${join(primary, HUB_MARKER_FILE)}`);
  if (
    !value ||
    typeof value !== 'object' ||
    !('version' in value) ||
    value.version !== 1 ||
    !('members' in value) ||
    !Array.isArray(value.members) ||
    Object.keys(value).length !== 2
  ) {
    throw invalid;
  }
  const names = new Set<string>();
  const entries: Array<unknown> = value.members;
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object' || !('name' in entry) || !('source' in entry) || Object.keys(entry).length !== 2) {
      throw invalid;
    }
    const { name, source } = entry;
    if (typeof name !== 'string' || typeof source !== 'string' || names.has(name) || isAbsolute(source) || /[\r\n\0]/.test(source)) {
      throw invalid;
    }
    checkHubMemberName(name);
    names.add(name);
    const target = resolve(primary, source);
    if (relative(primary, target) !== source || !source.startsWith(`..${sep}`) || !relative(target, primary).startsWith(`..${sep}`)) {
      throw invalid;
    }
    return { name, source: target };
  });
}

function manifestText(primary: string, members: Array<Member>): string {
  const document = { version: 1, members: members.map(({ name, source }) => ({ name, source: relative(primary, source) })) };
  parseManifest(primary, document);
  return `${JSON.stringify(document, null, 2)}\n`;
}

/** The listing follows the live shape. A valid marker retains even an empty hub. */
export async function readHubMarker(path: string): Promise<'symlink' | 'worktree' | undefined> {
  try {
    const file = join(path, HUB_MARKER_FILE);
    if (!(await lstat(file)).isFile()) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    if (JSON.stringify(parsed) === WORKTREE_MARKER) {
      return 'worktree';
    }
    parseManifest(path, parsed);
    return 'symlink';
  } catch {
    return undefined;
  }
}

export async function hasWorktreeMarker(path: string): Promise<boolean> {
  return (await readHubMarker(path)) === 'worktree';
}

export async function writeWorktreeMarker(path: string): Promise<void> {
  await writeFile(join(path, HUB_MARKER_FILE), `${WORKTREE_MARKER}\n`, { flag: 'wx' });
}

/** Literal root-anchored pattern for both links and directories. */
export function memberIgnoreLine(name: string): string {
  const escaped = name.replaceAll(/([\\*?[\]!#])/g, String.raw`\$1`).replace(/ +$/, (run) => run.replaceAll(' ', String.raw`\ `));
  return `/${escaped}`;
}

export function addMemberIgnore(content: string, name: string): string {
  const line = memberIgnoreLine(name);
  if (content.split('\n').includes(line)) {
    return content;
  }
  const separator = content !== '' && !content.endsWith('\n') ? '\n' : '';
  return `${content}${separator}${line}\n`;
}

export function removeMemberIgnore(content: string, name: string): string {
  const lines = content.split('\n');
  const at = lines.indexOf(memberIgnoreLine(name));
  if (at === -1) {
    return content;
  }
  lines.splice(at, 1);
  return lines.join('\n');
}

function git(path: string, ...args: Array<string>): Promise<string> {
  return runWorkspaceGit(path, ['--no-replace-objects', '--literal-pathspecs', ...args], 30_000);
}

/** Pin reads to a commit, never the index or the worktree's potentially dirty manifest. */
async function trackedManifest(primary: string, checkout: string, commit?: string) {
  if (commit !== undefined && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(commit)) {
    throw new Error('Expected a full commit ID');
  }
  const dotGit = await lstat(join(checkout, '.git')).catch(absent);
  if (!dotGit) {
    return undefined;
  }
  if (!dotGit.isFile() && !dotGit.isDirectory()) {
    throw new Error(`Invalid Git checkout: ${checkout}`);
  }
  const head =
    commit ??
    (await git(checkout, 'rev-parse', '--verify', '--quiet', 'HEAD').catch((error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 1) {
        return '';
      }
      throw error;
    }));
  if (!head) {
    return undefined;
  }
  const id = head.trim();
  const entry = await git(checkout, 'ls-tree', '-z', `${id}^{commit}`, '--', HUB_MARKER_FILE);
  if (!entry) {
    return undefined;
  }
  if (!entry.startsWith('100644 blob ')) {
    throw new Error(`Invalid tracked ${HUB_MARKER_FILE} in ${checkout}`);
  }
  const text = await git(checkout, 'cat-file', 'blob', `${id}:${HUB_MARKER_FILE}`);
  return { id, text, members: parseManifest(primary, JSON.parse(text)) };
}

/** Legacy membership has no Git snapshot. Inspect the primary, never nested task checkouts. */
async function legacyMembers(primary: string): Promise<Array<Member> | undefined> {
  const worktrees = new HubWorktrees(defaultWorktreeGitRunner);
  const members: Array<Member> = [];
  for (const entry of await readdir(primary, { withFileTypes: true })) {
    if (entry.name === '.git' || entry.name === 'AGENTS.md') {
      continue;
    }
    const child = join(primary, entry.name);
    if (entry.isDirectory()) {
      const checkout = await worktrees.recognizeForHistory(child);
      if (checkout && !checkout.sourceCandidates.includes(primary) && checkout.sourceCandidates.some((path) => !path.startsWith(`${primary}${sep}`))) {
        throw new Error(`Legacy worktree hubs cannot be task sources: ${primary}`);
      }
    } else if (entry.isSymbolicLink()) {
      const source = await realpath(child).catch((error: unknown) => {
        if (typeof error === 'object' && error !== null && 'code' in error && (error.code === 'ELOOP' || error.code === 'ENOTDIR')) {
          return undefined;
        }
        return absent(error);
      });
      if (!source || source === primary || source.startsWith(`${primary}${sep}`) || !(await lstat(source)).isDirectory()) {
        continue;
      }
      if (!(await lstat(join(source, '.git')).catch(absent))) {
        const instructions = await readFile(join(source, 'AGENTS.md'), 'utf8').catch(absent);
        if (!instructions || !parsePersonaFrontMatter(instructions)) {
          continue;
        }
      }
      checkHubMemberName(entry.name);
      members.push({ name: entry.name, source });
    }
  }
  return members.length ? members.sort((a, b) => a.name.localeCompare(b.name)) : undefined;
}

/** Sources are relative to the primary, even for stacked or historical task roots.
 * The caller verifies the resolved identities against current workspace discovery. */
export async function readHubMembers(primary: string, checkout: string, commit?: string): Promise<Array<Member> | undefined> {
  if (await hasWorktreeMarker(primary)) {
    throw new Error(`Legacy worktree hubs cannot be task sources: ${primary}`);
  }
  const tracked = await trackedManifest(primary, checkout, commit);
  if (tracked) {
    return tracked.members;
  }
  if ((primary !== checkout || commit !== undefined) && (await trackedManifest(primary, primary))) {
    throw new Error(`Selected commit has no tracked ${HUB_MARKER_FILE}`);
  }
  return legacyMembers(primary);
}

async function commit(path: string, message: string): Promise<void> {
  await git(path, '-c', 'user.name=Pimote', '-c', 'user.email=pimote@localhost', 'commit', '--only', '-m', message, '--', ...GENERATED);
}

export async function commitInitialHub(path: string, memberPaths: Array<string>): Promise<void> {
  const primary = await realpath(path);
  const members = await Promise.all(memberPaths.map(async (source) => ({ name: basename(source), source: (await realpath(source).catch(absent)) ?? source })));
  await writeFile(join(primary, HUB_MARKER_FILE), manifestText(primary, members), { flag: 'wx' });
  await git(primary, 'add', '--force', '--', ...GENERATED);
  await commit(primary, 'Create primary hub');
}

export async function assertUntrackedHubMarker(path: string): Promise<void> {
  if ((await trackedManifest(path, path)) || (await git(path, 'ls-files', '-z', '--', HUB_MARKER_FILE))) {
    throw new Error(`Cannot disband a hub with a tracked ${HUB_MARKER_FILE}`);
  }
}

/** Check the bytes again on the same descriptor that is about to be changed,
 * including during rollback. Do not follow a replacement link or edit a hard link. */
async function replaceGenerated(path: string, before: string, after: string): Promise<void> {
  const handle = await open(path, constants.O_RDWR | constants.O_NOFOLLOW);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.nlink !== 1 || !(await handle.readFile()).equals(Buffer.from(before))) {
      throw new Error(`Hub file changed: ${path}`);
    }
    const bytes = Buffer.from(after);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset, offset);
      if (bytesWritten === 0) {
        throw new Error(`Could not update hub file: ${path}`);
      }
      offset += bytesWritten;
    }
    await handle.truncate(bytes.length);
  } finally {
    await handle.close();
  }
}

async function assertEditable(primary: string, memberName: string): Promise<void> {
  const index = await git(primary, 'ls-files', '-v', '--stage', '-z', '--', ...GENERATED, memberName);
  const entries = index.split('\0').filter(Boolean);
  // Only ordinary tracked files qualify. Lowercase and S indicate index flags
  // that can hide user edits from status; a tracked member must never be unlinked.
  const valid = GENERATED.every((file) => entries.some((entry) => entry.startsWith('H 100644 ') && entry.endsWith(`\t${file}`)));
  if (!valid || entries.length !== GENERATED.length || (await git(primary, 'status', '--porcelain', '-z', '--', ...GENERATED))) {
    throw new Error(`Commit or discard changes to the managed hub files first: ${primary}`);
  }
}

type MemberChange = Member & { action: 'add' | 'remove'; nature: 'code' | 'persona'; representation: 'symlink' | 'worktree' };

/** Returns false for legacy layouts; changes to a tracked hub either commit fully or fail. */
export async function changePrimaryMember(primary: string, change: MemberChange): Promise<boolean> {
  if ((await realpath(primary)) !== primary) {
    throw new Error(`Hub path has changed: ${primary}`);
  }
  const tracked = await trackedManifest(primary, primary);
  if (!tracked) {
    if ((await lstat(join(primary, HUB_MARKER_FILE)).catch(absent)) && !(await hasWorktreeMarker(primary))) {
      throw new Error(`Uncommitted hub manifest: ${primary}`);
    }
    return false;
  }
  const { name, action, nature } = change;
  checkHubMemberName(name);
  if (change.representation !== 'symlink') {
    throw new Error(`A primary hub cannot contain worktree members: ${primary}`);
  }
  const source = (await realpath(change.source).catch(absent)) ?? change.source;
  const remaining = tracked.members.filter((member) => member.name !== name);
  const adding = action === 'add';
  if (adding ? remaining.length !== tracked.members.length : !tracked.members.some((member) => member.name === name && member.source === source)) {
    throw new Error(`Member link does not match the committed manifest: ${name}`);
  }
  const members = adding ? [...remaining, { name, source }] : remaining;
  const next = manifestText(primary, members);
  const link = join(primary, name);
  const previousLink = adding ? undefined : await readlink(link);
  if (previousLink !== undefined && ((await realpath(link).catch(absent)) ?? resolve(primary, previousLink)) !== source) {
    throw new Error(`Hub member link has changed: ${link}`);
  }
  await assertEditable(primary, name);
  const head = await readHead(primary, primary);
  if (!head.branch || head.commit !== tracked.id) {
    throw new Error(`Hub HEAD changed or is detached: ${primary}`);
  }
  const [agents, ignore] = await Promise.all(['AGENTS.md', '.gitignore'].map((file) => git(primary, 'cat-file', 'blob', `${tracked.id}:${file}`)));
  const changes = [
    [HUB_MARKER_FILE, tracked.text, next],
    [
      'AGENTS.md',
      agents,
      adding
        ? injectMemberLine(agents, seededMemberLine(name, nature))
        : removeMemberLine(removeMemberLine(agents, seededMemberLine(name, 'code')), seededMemberLine(name, 'persona')),
    ],
    ['.gitignore', ignore, adding ? addMemberIgnore(ignore, name) : removeMemberIgnore(ignore, name)],
  ];
  const undo: Array<() => Promise<void>> = [];
  try {
    for (const [file, before, after] of changes) {
      if (before === after) {
        continue;
      }
      const path = join(primary, file);
      await replaceGenerated(path, before, after);
      undo.push(() => replaceGenerated(path, after, before));
    }
    if (previousLink === undefined) {
      await symlink(source, link);
      undo.push(async () => {
        if ((await readlink(link)) === source) {
          await unlink(link);
        }
      });
    } else {
      if ((await readlink(link)) !== previousLink) {
        throw new Error(`Hub member link has changed: ${link}`);
      }
      await unlink(link);
      undo.push(() => symlink(previousLink, link));
    }
    if ((await git(primary, 'rev-parse', 'HEAD')).trim() !== tracked.id) {
      throw new Error(`Hub HEAD changed: ${primary}`);
    }
    await commit(primary, `${adding ? 'Add' : 'Remove'} hub member ${name}`);
    return true;
  } catch (error) {
    const failures: Array<unknown> = [];
    for (const rollback of undo.reverse()) {
      await rollback().catch((error_: unknown) => failures.push(error_));
    }
    if (failures.length) {
      throw new AggregateError([error, ...failures], `Could not roll back all changes to ${primary}. Check its files and links before retrying.`, { cause: error });
    }
    throw error;
  }
}
