import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, rmdir } from 'node:fs/promises';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { TextDecoder } from 'node:util';
import type { TaskGitStatus, TaskRequest } from '../../shared/dist/index.js';
import { RecorderGitError, runRecorderGit } from './git-process.js';
import { resolveCwdCheckout, sameCheckout } from './conversation-change-history/git.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const gitOptions = ['--no-replace-objects', '-c', 'submodule.recurse=false'];

async function git(cwd: string, ...args: Array<string>): Promise<string> {
  const output = await runRecorderGit(cwd, [...gitOptions, ...args], { rejectStderr: true });
  return decoder.decode(output).replace(/\n$/, '');
}

async function checkout(path: string) {
  const marker = join(path, '.git');
  const info = await lstat(marker);
  if ((!info.isFile() && !info.isDirectory()) || (await realpath(path)) !== path) {
    throw new Error(`Not a canonical Git checkout: ${path}`);
  }
  const found = await resolveCwdCheckout(path);
  if (found.kind !== 'found' || found.value.checkoutPath !== path) {
    throw new Error(`Not a Git checkout root: ${path}`);
  }
  const { gitDir, commonGitDir } = found.value;
  if (info.isDirectory()) {
    if (gitDir !== marker || commonGitDir !== marker) {
      throw new Error(`Unexpected repository identity: ${path}`);
    }
  } else {
    // A gitfile can point at any checkout, even a sibling in this repository. Require the reverse registration too.
    const backlink = join(gitDir, 'gitdir');
    if (dirname(gitDir) !== join(commonGitDir, 'worktrees') || !(await lstat(backlink)).isFile()) {
      throw new Error(`Not a registered worktree: ${path}`);
    }
    const registered = decoder.decode(await readFile(backlink)).replace(/\n$/, '');
    if (resolve(gitDir, registered) !== marker) {
      throw new Error(`Worktree registration does not match ${path}`);
    }
  }
  return found.value;
}

async function branchChoices(source: string) {
  await checkout(source);
  const refs = await git(source, 'for-each-ref', '--format=%(refname)%00%(objectname)%00%(symref)%00%(HEAD)', 'refs/heads/', 'refs/remotes/');
  const choices = new Map<string, string>();
  let origin: string | undefined;
  let current: string | undefined;
  for (const line of refs.split('\n')) {
    const [ref, oid, symref, selected] = line.split('\0');
    if (ref === 'refs/remotes/origin/HEAD' && symref?.startsWith('refs/remotes/origin/')) {
      origin = symref.slice('refs/remotes/origin/'.length);
    }
    if (!ref || symref) {
      continue;
    }
    const name = ref.replace(/^refs\/(?:heads|remotes)\//, '');
    if (choices.has(name)) {
      throw new Error(`Ambiguous Git branch: ${name}`);
    }
    choices.set(name, oid);
    if (selected === '*') {
      current = name;
    }
  }
  const defaults = origin ? [origin, `origin/${origin}`, 'main', 'master', current] : ['main', 'master', current];
  return { choices, defaultBranch: defaults.find((name) => name && choices.has(name)) };
}

export async function inspectRepo(source: string): Promise<{ branches: Array<string>; defaultBranch: string }> {
  const { choices, defaultBranch } = await branchChoices(source);
  if (!defaultBranch) {
    throw new Error(`No default Git branch at ${source}`);
  }
  return { branches: [...choices.keys()], defaultBranch };
}

export async function resolveBranch(source: string, branch: string): Promise<string> {
  const { choices } = await branchChoices(source);
  const oid = choices.get(branch);
  if (!oid) {
    throw new Error(`Unknown Git branch: ${branch}`);
  }
  return verifyCommit(source, oid);
}

async function verifyCommit(source: string, sha: string): Promise<string> {
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(sha)) {
    throw new Error('A full commit ID is required');
  }
  const commit = await git(source, 'rev-parse', '--verify', '--end-of-options', `${sha}^{commit}`);
  if (commit !== sha.toLowerCase()) {
    throw new Error(`Not a full commit ID: ${sha}`);
  }
  return commit;
}

export async function resolveCommit(source: string, sha: string): Promise<string> {
  await checkout(source);
  return verifyCommit(source, sha);
}

async function verifiedHead(source: string, path: string, expectedId?: string) {
  const primary = await checkout(source);
  const target = source === path ? primary : await checkout(path);
  if (expectedId && target.id !== expectedId) {
    throw new Error(`Task checkout replaced: ${path}`);
  }
  if (source !== path && (target.commonGitDir !== primary.commonGitDir || target.gitDir === primary.commonGitDir || target.gitDir === primary.gitDir)) {
    throw new Error(`Not a linked worktree of ${source}: ${path}`);
  }
  const listing = await git(source, 'worktree', 'list', '--porcelain', '-z');
  const matches = listing
    .split('\0\0')
    .map((record) => record.split('\0'))
    .filter(([entry]) => entry === `worktree ${path}`);
  const [entry] = matches;
  const oid = entry?.find((field) => field.startsWith('HEAD '))?.slice('HEAD '.length);
  const branch = entry?.find((field) => field.startsWith('branch refs/heads/'))?.slice('branch refs/heads/'.length);
  if (matches.length !== 1 || !oid || (!branch && !entry.includes('detached'))) {
    throw new Error(`Cannot verify Git registration for ${path}`);
  }
  const commit = await verifyCommit(source, oid);
  return { primary, target, head: branch ? { commit, branch } : { commit } };
}

export async function readHead(source: string, path: string, expectedId?: string): Promise<{ commit: string; branch?: string }> {
  return (await verifiedHead(source, path, expectedId)).head;
}

export async function addWorktree(source: string, path: string, commit: string): Promise<string> {
  const oid = await resolveCommit(source, commit);
  if (path !== resolve(path) || (await realpath(dirname(path))) !== dirname(path) || path.startsWith(`${source}${sep}`)) {
    throw new Error(`Invalid worktree destination: ${path}`);
  }
  // Git accepts an existing empty directory. Reserve the destination exclusively before giving it to Git.
  await mkdir(path);
  try {
    await runRecorderGit(source, [...gitOptions, 'worktree', 'add', '--detach', '--', path, oid]);
  } catch (error) {
    await rmdir(path).catch(() => {});
    throw error;
  }
  const { head, target } = await verifiedHead(source, path);
  if (head.branch || head.commit !== oid) {
    throw new Error(`Unexpected new checkout at ${path}`);
  }
  return target.id;
}

const operationMarkers = new Set([
  'locked',
  'rebase-merge',
  'rebase-apply',
  'sequencer',
  'MERGE_HEAD',
  'MERGE_AUTOSTASH',
  'CHERRY_PICK_HEAD',
  'REVERT_HEAD',
  'REBASE_HEAD',
  'BISECT_START',
  'SQUASH_MSG',
]);

async function requireClean(path: string, gitDir: string, memberNames: Array<string>) {
  const active = (await readdir(gitDir)).find((file) => operationMarkers.has(file) || file.endsWith('.lock'));
  if (active) {
    throw new Error(`Worktree locked or Git operation in progress: ${active}`);
  }
  const status = await git(path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=normal', '--ignored=matching', '--ignore-submodules=none');
  for (const entry of status.split('\0')) {
    if (!entry) {
      continue;
    }
    const name = entry.slice(3).replace(/\/$/, '');
    if ((entry.startsWith('!! ') || entry.startsWith('?? ')) && basename(name) === name && memberNames.includes(name)) {
      const member = await lstat(join(path, name));
      if (member.isSymbolicLink() || (member.isDirectory() && (await lstat(join(path, name, '.git'))).isFile())) {
        continue;
      }
    }
    if (entry.startsWith('!! ')) {
      if (memberNames.includes(name) || (entry.endsWith('/') && existsSync(join(path, name, '.git')))) {
        throw new Error(`Unexpected hub member or nested checkout: ${name}`);
      }
      continue;
    }
    const kind = entry.startsWith('?? ') ? 'Untracked file' : 'Uncommitted changes';
    throw new Error(`${kind}: ${name}`);
  }
  // Git status can suppress local changes to assume-unchanged or skip-worktree paths.
  const index = await git(path, 'ls-files', '-v', '--stage', '-z');
  for (const entry of index.split('\0')) {
    if (!entry) {
      continue;
    }
    if (!entry.startsWith('H ')) {
      throw new Error('Cannot verify all tracked files; check index flags or sparse checkout');
    }
    if (entry.startsWith('H 160000 ')) {
      const submodule = entry.slice(entry.indexOf('\t') + 1);
      if ((await readdir(join(path, submodule))).length) {
        throw new Error(`Populated submodule: ${submodule}`);
      }
    }
  }
}

async function verifiedSquash(source: string, head: string, landed: string, target: string): Promise<boolean> {
  try {
    const commit = await verifyCommit(source, landed);
    if (await git(source, 'rev-list', '--max-count=1', commit, '--not', target)) {
      return false;
    }
    const [tree, parent, other] = (await git(source, 'show', '-s', '--format=%T %P', commit)).split(' ');
    if (!parent || other) {
      return false;
    }
    // Replay at landing time, not against today's branch tip. An empty commit is not evidence of a squash.
    return tree !== (await git(source, 'rev-parse', `${parent}^{tree}`)) && tree === (await git(source, 'merge-tree', '--write-tree', parent, head));
  } catch (error) {
    // Conflicts, missing objects and unsupported Git versions cannot prove a squash.
    if (error instanceof RecorderGitError) {
      return false;
    }
    throw error;
  }
}

async function landingStatus(source: string, head: string, landed?: string) {
  const { choices, defaultBranch } = await branchChoices(source);
  const target = defaultBranch && choices.get(defaultBranch);
  if (target) {
    if (head === target || !(await git(source, 'rev-list', '--max-count=1', head, '--not', target))) {
      return { containedBy: defaultBranch };
    }
    if (landed && (await verifiedSquash(source, head, landed, target))) {
      return { squash: landed };
    }
  }
  const containedBy = await git(source, 'for-each-ref', '--contains', head, '--sort=-HEAD', '--count=1', '--format=%(refname:short)', 'refs/heads/', 'refs/remotes/');
  return containedBy ? { containedBy, unmergedInto: defaultBranch ?? 'the default branch' } : undefined;
}

async function comparePrimary(source: string, head: string) {
  const { primary, head: current } = await verifiedHead(source, source);
  const [ahead, behind] = (await git(source, 'rev-list', '--left-right', '--count', `${head}...${current.commit}`)).split(/\s+/).map(Number);
  let blocked: string | undefined;
  try {
    await requireClean(source, primary.gitDir, []);
  } catch (error) {
    blocked = error instanceof Error ? error.message : String(error);
  }
  return { branch: current.branch, primary: current.commit, ahead, behind, blocked };
}

export async function archiveGitStatus(source: string, name: string, head: string, landed?: string, risk?: ArchiveReviewRequiredError): Promise<TaskGitStatus> {
  const comparison = await comparePrimary(source, head);
  const subject = await git(source, 'show', '-s', '--format=%s', head);
  const status = risk ? risk.unmerged : await landingStatus(source, head, landed);
  if (!risk && (!status || status.unmergedInto)) {
    throw new Error('Git history changed. Refresh Git status.');
  }
  return {
    ...comparison,
    name,
    head,
    subject,
    ...status,
    unverifiedSquash: risk ? landed : undefined,
    abandoned: risk?.tips.slice(1) ?? [],
  };
}

export async function fastForward(source: string, path: string, expectedId: string | undefined, members: Array<string>, request: Extract<TaskRequest, { op: 'fast_forward' }>) {
  const { primary, target, head } = await verifiedHead(source, path, expectedId);
  if (source === path || head.commit !== request.to) {
    throw new Error('Task checkout changed. Refresh Git status.');
  }
  await requireClean(path, target.gitDir, members);
  const comparison = await comparePrimary(source, head.commit);
  if (comparison.blocked) {
    throw new Error(comparison.blocked);
  }
  if (comparison.branch !== request.branch || comparison.primary !== request.from || !comparison.ahead || comparison.behind) {
    throw new Error('Cannot fast-forward the reviewed branch. Refresh Git status.');
  }
  const current = await verifiedHead(source, path, expectedId);
  const destination = await readHead(source, source);
  if (
    !sameCheckout(primary, current.primary) ||
    !sameCheckout(target, current.target) ||
    current.head.commit !== head.commit ||
    destination.commit !== request.from ||
    destination.branch !== request.branch
  ) {
    throw new Error('Checkout changed. Refresh Git status.');
  }
  await runRecorderGit(source, [...gitOptions, 'merge', '--ff-only', '--no-squash', '--no-autostash', '--no-overwrite-ignore', head.commit]);
  const result = await readHead(source, source);
  if (result.branch !== request.branch || result.commit !== head.commit) {
    throw new Error('Unexpected branch after fast-forward. Refresh Git status.');
  }
}

interface UnmergedBranch {
  containedBy: string;
  unmergedInto: string;
}

export class ArchiveReviewRequiredError extends Error {
  constructor(
    readonly head: string,
    readonly tips: Array<string>,
    reason: string,
    readonly unmerged?: UnmergedBranch,
  ) {
    super(reason);
  }

  approval(taskId: string, discard: boolean): RemovalApproval {
    if (this.unmerged) {
      return { unmerged: this.unmerged };
    }
    return discard ? { discardTips: this.tips } : { preservedTask: taskId };
  }

  approvedBy(approval?: RemovalApproval) {
    if (this.unmerged) {
      const reviewed = approval?.unmerged;
      return approval?.rollback || (reviewed?.containedBy === this.unmerged.containedBy && reviewed.unmergedInto === this.unmerged.unmergedInto);
    }
    return this.tips.every((tip) => approval?.discardTips?.includes(tip));
  }
}

const archiveRefs = (taskId: string) => `refs/pimote/archived/${taskId}`;

export async function preserveCommits(source: string, taskId: string, tips: Array<string>) {
  const commands = tips.map((oid) => `update ${archiveRefs(taskId)}/${oid} ${oid}\n`);
  await runRecorderGit(source, [...gitOptions, 'update-ref', '--no-deref', '--stdin'], { input: Buffer.from(commands.join('')), rejectStderr: true });
}

async function removalRisk(source: string, path: string, head: string, landed?: string, preservedTask?: string): Promise<ArchiveReviewRequiredError | undefined> {
  const status = await landingStatus(source, head, landed);
  if (status) {
    if (status.unmergedInto) {
      return new ArchiveReviewRequiredError(head, [], `On ${status.containedBy}, not merged into ${status.unmergedInto}.`, status);
    }
    return undefined;
  }
  const refs = ['--branches', '--remotes'];
  // A backup protects only the approved history. Conversation shutdown may have added more reflog entries.
  if (preservedTask) {
    refs.push(`--glob=${archiveRefs(preservedTask)}/*`);
  }
  // Removing the checkout drops its private reflog. Keep tips of abandoned lines, not one ref per commit.
  const history = [...new Set((await git(path, 'reflog', 'show', '--format=%H', 'HEAD')).split('\n').filter((oid) => oid && oid !== head))];
  const abandoned = new Set<string>();
  for (let i = 0; i < history.length; i += 256) {
    const batch = history.slice(i, i + 256);
    const excluded = [head, ...refs];
    // Each protected tip covers its full ancestry. Avoid materializing that history in the server.
    for (;;) {
      const tip = await git(source, 'rev-list', '--max-count=1', ...batch, '--not', ...excluded);
      if (!tip) {
        break;
      }
      abandoned.add(tip);
      excluded.push(tip);
    }
  }
  if (preservedTask && !(await git(source, 'rev-list', '--max-count=1', head, '--not', ...refs))) {
    return abandoned.size ? new ArchiveReviewRequiredError(head, [head, ...abandoned], 'Earlier commits changed during archive. Review Git status again.') : undefined;
  }
  const reasons = ['The final commit is not on any local or remote-tracking branch.'];
  if (landed) {
    reasons.push('Pimote could not verify the reported squash merge.');
  }
  if (abandoned.size) {
    reasons.push('Some earlier commits are not on any branch.');
  }
  return new ArchiveReviewRequiredError(head, [head, ...abandoned], reasons.join(' '));
}

export interface RemovalApproval {
  rollback?: true;
  unmerged?: UnmergedBranch;
  preservedTask?: string;
  discardTips?: Array<string>;
}

export async function checkRemoval(
  source: string,
  path: string,
  landed?: string,
  memberNames: Array<string> = [],
  expectedId?: string,
  approval?: RemovalApproval,
): Promise<string> {
  if (source === path) {
    throw new Error('Cannot remove a primary workspace');
  }
  const { primary, target, head } = await verifiedHead(source, path, expectedId);
  const risk = await removalRisk(source, path, head.commit, landed, approval?.preservedTask);
  await requireClean(path, target.gitDir, memberNames);
  const current = await verifiedHead(source, path);
  if (current.head.commit !== head.commit || !sameCheckout(primary, current.primary) || !sameCheckout(target, current.target)) {
    throw new Error(`Git checkout changed during archive: ${path}`);
  }
  if (risk && !risk.approvedBy(approval)) {
    throw risk;
  }
  return head.commit;
}

export async function removeWorktree(source: string, path: string, expectedCommit?: string, landed?: string, expectedId?: string, approval?: RemovalApproval): Promise<void> {
  const actual = await checkRemoval(source, path, landed, [], expectedId, approval);
  if (expectedCommit !== undefined && actual !== expectedCommit) {
    throw new Error(`Git HEAD changed during archive: ${path}`);
  }
  await runRecorderGit(source, [...gitOptions, 'worktree', 'remove', '--', path]);
}
