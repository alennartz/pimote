#!/usr/bin/env node
// End-to-end smoke for the workspace-management topic (dashboard, hubs, manager).
//
// Boots the real pimote server in an isolated HOME against a fabricated
// multi-root workspace tree (nested entries beneath skipped wrappers, Agent
// homes, a shortcut-linked external repo, a dirty repo, named branches, a
// fabricated pi session), and drives the real PWA with agent-browser plus a second
// WebSocket probe client (two-client `workspaces_changed` sync).
//
// Workspace-UX flows under test: repository, hub, and Agent creation,
// hub member add/remove ("Manage members…"), the guarded
// legacy worktree-hub disband (dirty, observed-conversation, and
// detached-HEAD reachability rejections, then a successful disband that
// closes the idle observerless hub conversation itself), and workspace
// archive/restore from the row context menu.
//
// Discovery semantics under test: sparse scan with no depth bound (nested
// entries under SKIPPED wrappers are discovered, never inside included git
// repos), Agents via SOUL.md, shortcuts via top-level out-of-tree symlinks
// of code workspaces, and WorkspaceInfo defaults.
//
// Shared boot/probe/browser helpers live in tools/manual-test/lib/.
//
// Optional environment variables:
//   PM_SHOTS=/tmp/dir  keep coherence screenshots outside the disposable sandbox
//   PM_KEEP=1          keep the sandbox even on a passing run
//   PM_AGENTS_CONFIG   path to a JSON file with an agents object for live chats

import { copyFile, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

import { makeReporter } from '../lib/report.mjs';
import { freePort, gitInit, writeAgent, seedSession, startPimote, stopPimote, waitForListening } from '../lib/sandbox.mjs';
import { WsProbe } from '../lib/ws-probe.mjs';
import { WORKSPACE_INPUT, MANAGER_INPUT, makeBrowserHelpers, revealHomeConversation } from '../lib/browser.mjs';
import { seedLegacyWorktreeHub } from '../../../server/test-utils/legacy-worktree-hub.ts';

const REAL_AGENT_DIR = join(process.env.HOME ?? '', '.pi', 'agent');
const BROWSER_SESSION = `project-management-${process.pid}`;

const { assert, soft, section, log, stats, softFailures } = makeReporter('pm-smoke');
const {
  browser,
  evalBrowser,
  fillSelector,
  closeRotationConversation,
  wait,
  revealWorkspace,
  rowText,
  rowIcon,
  starOnRow,
  rowRenderedNow,
  openRowMenu,
  clickMenuItem,
  clickDialogButton,
} = makeBrowserHelpers({
  session: BROWSER_SESSION,
  log,
});

// fixtures

/** A Pimote extension module (default factory) registering the smoke workspace
 *  source through the extension host's `workspaces.registerSource` seam. */
function workspaceSourceModule({ repoDir, hubDir, agentHome, agentRepo, memberPath, hookLog }) {
  return `// Smoke fixture Pimote extension — @pimote/sdk/workspaces vocabulary.
import { appendFile, mkdir, writeFile } from 'node:fs/promises';
import { execFile as execFileCb } from 'node:child_process';
import { promisify } from 'node:util';
const execFile = promisify(execFileCb);

const REPO = ${JSON.stringify(repoDir)};
const HUB = ${JSON.stringify(hubDir)};
const MEMBER = ${JSON.stringify(memberPath)};
const HOOK_LOG = ${JSON.stringify(hookLog)};

/** @type {import('@pimote/sdk/workspaces').WorkspaceSource} */
const smokeSource = {
  id: 'smoke-source',
  async list() {
    return [
      { kind: 'repo', path: REPO, name: 'source-repo', branch: null, dirty: false, ahead: 0, behind: 0, tags: ['from-source'] },
      { kind: 'hub', path: HUB, name: 'kiwi', memberPaths: [MEMBER] },
      { kind: 'agent', path: ${JSON.stringify(agentHome)}, tags: ['support'] },
      { kind: 'agent', path: HUB + '-unmarked' },
      { kind: 'repo', path: ${JSON.stringify(agentRepo)}, name: 'reviewer', branch: null, dirty: false, ahead: 0, behind: 0 },
    ];
  },
  /** Open hook: self-filter by path, scaffold the missing repo entry. */
  async onWorkspaceOpen(workspacePath) {
    await appendFile(HOOK_LOG, workspacePath + '\\n');
    if (workspacePath === REPO) {
      await mkdir(REPO, { recursive: true });
      await execFile('git', ['-C', REPO, 'init', '-b', 'main']);
      await writeFile(REPO + '/README.md', '# source-repo\\n');
    }
  },
};

export default function smokeSourceExtension(context) {
  context.workspaces.registerSource(smokeSource);
}
`;
}

/** Prompt the viewed conversation through the ordinary conversation composer
 *  (manager conversations are ordinary conversations on the conversation surface). */
async function sendConversationPrompt(text) {
  const filled = await fillSelector('textarea[aria-label="Message"]', text);
  if (filled !== true) {
    return false;
  }
  await evalBrowser(`(() => { const b = document.querySelector('button[title="Send"]'); if (!b) return false; b.click(); return true; })()`);
  return true;
}

/** Close any other smoke conversations the client adopts until we reach Home. */
async function closeViewedConversation() {
  for (let attempt = 0; attempt < 5; attempt++) {
    if (await evalBrowser(`Boolean(document.querySelector('${MANAGER_INPUT}'))`)) {
      if (await evalBrowser('innerWidth >= 768')) {
        await browser(['press', 'Control+/']);
      }
      return true;
    }
    if (await evalBrowser("location.pathname === '/conversations'")) {
      await browser(['press', 'Control+/']);
      await browser(['click', '[data-rotation-rail] button[aria-label="Ask Manager"]']);
    } else {
      await closeRotationConversation();
    }
    await wait(1000);
  }
  return false;
}

async function openManagerChat() {
  await browser(['find', 'role', 'button', 'click', '--name', 'Agents', '--exact']);
  await browser(['click', 'section[aria-label="Agents"] button[data-home-result]:has-text("Manager")']);
  return waitForConversationSurface();
}

// flow primitives

/** Poll `fact` until it holds; false on timeout. */
async function waitUntil(fact, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await fact()) {
      return true;
    }
    if (Date.now() >= deadline) {
      return false;
    }
    await wait(250);
  }
}

/** Path exists on disk (files, directories, symlink targets). */
async function exists(path) {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** Wait for a resolved conversation, not the Home field or the wizard's textarea. */
async function waitForConversationSurface(timeoutMs = 15_000) {
  const startedAt = Date.now();
  let lastDetail = '';
  const mounted = await waitUntil(async () => {
    const state = await evalBrowser(`(() => ({
        composer: Boolean(document.querySelector('#conversation-composer:not(:disabled)')),
        url: location.pathname,
      }))()`);
    const detail = JSON.stringify(state);
    if (detail !== lastDetail) {
      log(`conversation-surface t=${Date.now() - startedAt}ms ${detail}`);
      lastDetail = detail;
    }
    return state?.composer && state.url.startsWith('/conversations/') && !state.url.includes('pending-');
  }, timeoutMs);
  if (mounted !== true) {
    const state = await evalBrowser(`(() => ({
      url: location.pathname,
      dialog: Boolean(document.querySelector('[role="dialog"]')),
      dialogText: document.querySelector('[role="dialog"]')?.innerText?.slice(0, 400) ?? null,
      pageHead: document.body.innerText.slice(0, 200),
    }))()`);
    log('conversation-surface timeout state:', JSON.stringify(state));
  }
  return mounted;
}

async function openCreationWizard() {
  await browser(['click', 'button[aria-label="New"]']);
  await browser(['find', 'role', 'menuitem', 'click', '--name', 'Create workspace']);
  return waitUntil(() => evalBrowser(`Boolean(document.querySelector('[role="dialog"] button[aria-label="New repository"]'))`));
}

/** Click one wizard kind button by its WorkspaceNatureIcon glyph inside the dialog. */
async function clickWizardKind(kind) {
  const clicked = await evalBrowser(
    `(() => { const icon = document.querySelector('[role="dialog"] button[aria-label="New ${kind}"] [data-workspace-icon=${JSON.stringify(kind)}]'); if (!icon) return false; icon.closest('button')?.click(); return true; })()`,
  );
  await wait(200);
  return clicked === true;
}

async function pickWizardRoot(rootPath) {
  const selector = '[role="dialog"] select';
  await browser(['select', selector, rootPath]);
  return (await evalBrowser(`document.querySelector('${selector}').value`)) === rootPath;
}

/** Click the dialog workspace row whose text carries the path (MemberPicker rows);
 *  returns the match count so callers pin selector uniqueness. */
async function clickDialogWorkspaceRow(path) {
  const count = await evalBrowser(
    `(() => { const rows = Array.from(document.querySelectorAll('[role="dialog"] button')).filter((b) => b.textContent?.includes(${JSON.stringify(path)})); rows[0]?.click(); return rows.length; })()`,
  );
  await wait(200);
  return Number(count);
}

/** The wizard text-step title above its textarea ("Vision" | "SOUL.md"). */
async function textStepTitle() {
  return await evalBrowser(`document.querySelector('[role="dialog"] textarea')?.labels?.[0]?.textContent?.trim() ?? ''`);
}

async function main() {
  console.log('[pm-smoke] workspace-management dashboard/hub/manager smoke');
  const sandboxHome = await mkdtemp(join(tmpdir(), 'project-management-smoke-'));
  const configDir = join(sandboxHome, '.config', 'pimote');
  await mkdir(configDir, { recursive: true });

  const agentDir = join(sandboxHome, 'agent');
  await mkdir(agentDir, { recursive: true });
  const agents = process.env.PM_AGENTS_CONFIG ? JSON.parse(await readFile(process.env.PM_AGENTS_CONFIG, 'utf8')).agents : undefined;
  if (agents && (await exists(join(REAL_AGENT_DIR, 'models.json')))) {
    await copyFile(join(REAL_AGENT_DIR, 'models.json'), join(agentDir, 'models.json'));
  }

  // Workspace tree (two configured roots + one external dir outside them).
  //     gamma is a SKIPPED wrapper (no marker, no .git): nested entries under
  //     it are discovered at any depth — there is no depth bound. Included
  //     git repos stop descent, so no fixture nests repos inside them.
  const rootA = join(sandboxHome, 'projects');
  const rootB = join(sandboxHome, 'work');
  const externalDir = join(sandboxHome, 'external'); // outside the scan roots
  await gitInit(join(rootA, 'alpha'), 'main');
  await gitInit(join(rootA, 'beta'), 'main', { dirty: true });
  await gitInit(join(rootA, 'gamma', 'lib'), 'main');
  await gitInit(join(rootA, 'gamma', 'sub', 'deep-repo'), 'main');
  await gitInit(join(rootA, 'gamma', 'sub', 'deeper', 'deepest'), 'main'); // deep under a skipped wrapper — discovered
  await gitInit(join(rootB, 'delta'), 'feature/zebra');
  await gitInit(join(externalDir, 'charlie'), 'main'); // external repo, reached via shortcut
  await writeAgent(join(rootA, 'omega'), 'Omega', 'Fixture Agent without links');
  await gitInit(join(rootA, 'sigma'), 'main');
  await writeAgent(join(rootA, 'sigma'), 'Sigma Agent', 'Fixture Agent with a link');
  await symlink(join(externalDir, 'charlie'), join(rootA, 'gamma', 'lib', 'ext'));
  await gitInit(join(externalDir, 'private-repo'), 'main');
  await symlink(join(externalDir, 'private-repo'), join(rootA, 'sigma', 'ext'));
  await seedSession(join(agentDir, 'sessions'), join(rootA, 'alpha'), 'What is the launch checklist?', '1. Fuel the rocket. 2. Wake the manager.');

  // Workspace-source fixture (SDK workspace vocabulary): a missing repo entry
  //     provisioned by its onWorkspaceOpen hook (under a scan root, so the next
  //     scan flips its missing state), plus a hub entry that pimote would
  //     materialize on open (never opened here).
  const sourceRepoDir = join(rootB, 'source-repo');
  const sourceHubDir = join(externalDir, 'kiwi');
  const agentHome = join(externalDir, 'support');
  await writeAgent(agentHome, 'Support', 'Outside the scan roots');
  const agentRepo = join(externalDir, 'reviewer');
  await gitInit(agentRepo, 'main');
  await writeFile(join(agentRepo, 'SOUL.md'), 'You review changes.\n');
  const hookLog = join(sandboxHome, 'workspace-source-hooks.log');
  const sourcesDir = join(configDir, 'extensions');
  await mkdir(sourcesDir, { recursive: true });
  await writeFile(
    join(sourcesDir, 'smoke-workspace-source.mjs'),
    workspaceSourceModule({ repoDir: sourceRepoDir, hubDir: sourceHubDir, agentHome, agentRepo, memberPath: join(rootB, 'delta'), hookLog }),
  );

  const configPath = join(configDir, 'config.json');
  const config = {
    roots: [rootA, rootB],
    agents,
    port: 0, // replaced below
    bufferSize: 100,
    updateCheck: false,
  };
  const port = await freePort();
  config.port = port;
  await writeFile(configPath, JSON.stringify(config, null, 2));

  const logPath = join(sandboxHome, 'pimote.log');
  const shotsDir = process.env.PM_SHOTS ? pathResolve(process.env.PM_SHOTS) : sandboxHome;
  await mkdir(shotsDir, { recursive: true });

  log('sandbox HOME =', sandboxHome);
  log('roots        =', rootA, '+', rootB);
  log('port         =', port);
  log('Agent chats =', agents ? 'live' : 'not configured');

  let child;
  const westDir = join(rootA, 'west');
  const zuluDir = join(rootA, 'zulu');
  const epsilon = join(rootA, 'epsilon');
  const rhoDir = join(rootA, 'rho');
  const novaDir = join(rootA, 'nova');
  const kappaDir = join(rootA, 'kappa');
  const vaneDir = join(rootA, 'vane');
  const onyxDir = join(rootA, 'onyx');
  const omegaDir = join(rootA, 'omega');
  const sigmaDir = join(rootA, 'sigma');
  const charlieDir = join(externalDir, 'charlie');
  const deepRepoDir = join(rootA, 'gamma', 'sub', 'deep-repo');

  try {
    await seedLegacyWorktreeHub(vaneDir, [join(rootA, 'alpha')], [omegaDir]);
    await seedLegacyWorktreeHub(onyxDir, [join(rootA, 'alpha')], [omegaDir]);
    child = startPimote({ port, sandboxHome, agentDir, configPath, logPath });
    await waitForListening(child, port, logPath);

    section('W — list_workspaces structural probes (sparse scan, Agents, shortcuts)');
    let probeA = new WsProbe(port, `pm-probe-a-${randomUUID().slice(0, 8)}`);
    let probeB = new WsProbe(port, `pm-probe-b-${randomUUID().slice(0, 8)}`);
    await probeA.open();
    await probeB.open();

    const list1 = await probeA.listWorkspaces();
    const workspaces1 = list1.data?.workspaces ?? [];
    const byPath = new Map(workspaces1.map((f) => [f.path, f]));
    assert(list1.success === true, 'list_workspaces succeeds');
    assert(list1.data?.roots?.length === 2 && list1.data.roots.includes(rootA) && list1.data.roots.includes(rootB), 'roots echo both configured roots');
    for (const name of ['alpha', 'beta', 'delta']) {
      assert(byPath.has(name === 'delta' ? join(rootB, 'delta') : join(rootA, name)), `discovered repository: ${name}`);
    }
    // Sparse descent: skipped wrappers are not entries; nested entries below
    // them surface at any depth — there is no depth bound.
    assert(!byPath.has(join(rootA, 'gamma')), 'skipped wrapper (gamma) is NOT a workspace row');
    assert(byPath.has(join(rootA, 'gamma', 'lib')), 'nested entry under skipped wrapper discovered (gamma/lib)');
    assert(byPath.has(deepRepoDir), 'nested entry discovered (gamma/sub/deep-repo)');
    assert(byPath.has(join(rootA, 'gamma', 'sub', 'deeper', 'deepest')), 'deeply nested entry discovered — no depth bound (…/deepest)');
    const omega = byPath.get(omegaDir);
    const sigma = byPath.get(sigmaDir);
    assert(
      omega?.nature === 'agent' && omega?.agent?.name === 'Omega' && omega?.agent?.description === 'Fixture Agent without links',
      'Agent row carries the configured name and description',
    );
    assert(omega?.name === 'omega', 'workspace name is the basename, never the Agent name');
    assert(sigma?.nature === 'agent' && sigma?.agent?.name === 'Sigma Agent', 'SOUL.md takes precedence over Git');
    assert(sigma?.shortcutCount === 0 && !sigma.hub && !sigma.members, 'links in an Agent home do not create shortcuts or hub members');
    assert(!byPath.has(join(externalDir, 'private-repo')), 'discovery does not follow links from Agent homes');
    assert((byPath.get(join(rootA, 'beta'))?.shortcutCount ?? -1) === 0, 'plain repository reports shortcutCount 0');
    assert(byPath.get(charlieDir)?.nature === 'code', 'external repo reached via shortcut is its own repository row');
    const support = byPath.get(agentHome);
    assert(support?.nature === 'agent' && support.agent?.name === 'Support' && support.tags.includes('support'), 'source Agent carries its metadata and tags');
    assert(!byPath.has(sourceHubDir + '-unmarked'), 'a source cannot declare an Agent without SOUL.md');
    assert(byPath.get(agentRepo)?.nature === 'agent', 'SOUL.md identifies an Agent in a source-listed repository without agent.json');
    const sourceRepoRow = byPath.get(sourceRepoDir);
    assert(sourceRepoRow?.missing === true, 'source-listed repo absent on disk reports missing: true');
    assert(
      JSON.stringify(sourceRepoRow?.tags) === JSON.stringify(['from-source']) && (sourceRepoRow?.userTags ?? []).length === 0,
      'source tags land on the row without user tags',
    );
    const kiwi = byPath.get(sourceHubDir);
    assert(kiwi?.missing === true && kiwi?.repos?.length === 1, 'source hub row is missing on disk with its member repo listed');
    // WorkspaceInfo defaults across the board.
    const badDefaults = workspaces1.filter(
      (f) =>
        typeof f.path !== 'string' ||
        typeof f.name !== 'string' ||
        f.name !== f.path.split('/').filter(Boolean).at(-1) ||
        (f.nature !== 'code' && f.nature !== 'agent') ||
        typeof f.shortcutCount !== 'number' ||
        f.favorite !== false ||
        f.archived !== false ||
        !Array.isArray(f.tags) ||
        typeof f.missing !== 'boolean' ||
        typeof f.activeConversationCount !== 'number' ||
        typeof f.externalProcessCount !== 'number',
    );
    assert(badDefaults.length === 0, `every WorkspaceInfo row carries required defaults + basename names (${workspaces1.length} rows)`);
    assert(
      workspaces1.every((row) => row.nature === 'agent' || !row.agent),
      'code rows omit Agent metadata',
    );
    assert(list1.data.total === workspaces1.length && list1.data.more === false, 'small windows accumulate the complete pinned listing');
    const agentMatches = await probeA.listWorkspaces({ query: 'Sigma Agent' });
    assert(agentMatches.data.total === 1 && agentMatches.data.workspaces[0]?.path === sigmaDir, 'server-authoritative search filters the full pinned order');

    // Own repo facts feed dashboard rows. Complete list_repos remains a picker seam.
    assert(byPath.get(join(rootB, 'delta'))?.repo?.branch === 'feature/zebra', 'plain workspace row carries its own branch facts');
    assert(byPath.get(join(rootA, 'beta'))?.repo?.dirty === true, 'plain workspace row carries its own dirty facts');
    assert(omega?.repo === undefined && sigma?.repo === undefined, 'Agent rows omit own repo facts');
    const reposList = await probeA.send({ type: 'list_repos' });
    const repoByPath = new Map((reposList.data?.repos ?? []).map((r) => [r.path, r]));
    assert(repoByPath.get(join(rootB, 'delta'))?.branch === 'feature/zebra', 'delta reports branch feature/zebra (list_repos)');
    assert(repoByPath.get(join(rootA, 'beta'))?.dirty === true, 'beta reports dirty=true (list_repos)');
    assert(repoByPath.get(join(rootA, 'alpha'))?.dirty === false, 'alpha reports dirty=false (list_repos)');
    assert(repoByPath.get(join(rootA, 'alpha'))?.branch === 'main', 'alpha reports branch main (list_repos)');
    assert(repoByPath.has(charlieDir), 'shortcut target repo appears in the repo index (list_repos)');
    assert(!repoByPath.has(omegaDir) && !repoByPath.has(sigmaDir) && !repoByPath.has(agentRepo), 'Agents are excluded from the repo index');

    section('W — update_workspace favorite + registry round-trip');
    const favResp = await probeA.send({ type: 'update_workspace', workspacePath: join(rootA, 'beta'), favorite: true });
    assert(favResp.success === true, 'update_workspace favorite succeeds');
    const list2 = await probeA.listWorkspaces();
    assert(list2.data.workspaces.find((f) => f.path === join(rootA, 'beta'))?.favorite === true, 'favorite round-trips through the registry');
    const bEvent = await probeB.waitForEvent('workspaces_changed', (e) => e.changed?.some((f) => f.path === join(rootA, 'beta') && f.favorite === true));
    assert(Boolean(bEvent), 'client B receives workspaces_changed with the favorite (two-client sync)');

    section('W — create_hub (server-level, disk effects)');
    const createResp = await probeB.send({ type: 'create_hub', name: 'west', root: rootA, memberPaths: [join(rootA, 'alpha'), join(rootA, 'beta')] });
    assert(createResp.success === true && createResp.data?.workspacePath === westDir, 'create_hub returns the hub workspace path');
    const westStat = await stat(join(westDir, 'AGENTS.md')).then(
      () => true,
      () => false,
    );
    assert(westStat, 'hub workspace exists on disk with AGENTS.md');
    const linkAlpha = await readlink(join(westDir, 'alpha')).catch(() => null);
    const linkBeta = await readlink(join(westDir, 'beta')).catch(() => null);
    assert(linkAlpha === join(rootA, 'alpha') && linkBeta === join(rootA, 'beta'), 'symlinks point at the absolute member paths');
    const westGit = await stat(join(westDir, '.git')).then(
      () => true,
      () => false,
    );
    assert(westGit, 'hub is self-describing: git init ran in the hub workspace');
    const westIgnore = await readFile(join(westDir, '.gitignore'), 'utf8').catch(() => '');
    const westIgnoreLines = westIgnore.split('\n').filter(Boolean);
    assert(
      westIgnoreLines.includes('/alpha') && westIgnoreLines.includes('/beta'),
      `.gitignore lists root-anchored member symlink patterns (got: ${JSON.stringify(westIgnoreLines)})`,
    );
    const agentsMd = await readFile(join(westDir, 'AGENTS.md'), 'utf8');
    assert(/alpha/i.test(agentsMd) && /beta/i.test(agentsMd) && /agents\.md/i.test(agentsMd), 'AGENTS.md names both members and the AGENTS convention');
    const aGotHub = await probeA.waitForEvent('workspaces_changed', (e) => e.changed?.some((f) => f.path === westDir && (f.repos?.length ?? 0) === 2));
    assert(Boolean(aGotHub), 'client A receives workspaces_changed with the new hub row (two-client sync)');
    const list3 = await probeA.listWorkspaces({ repin: true });
    const west = list3.data.workspaces.find((f) => f.path === westDir);
    assert(west?.repos?.length === 2 && west.repos.every((r) => r.branch), 'hub row lists both members with branch info (registry membership)');
    assert(west?.nature === 'code' && west?.shortcutCount === 2, 'hub classifies as code with shortcutCount = member count');
    assert(west.repos.find((r) => r.path === join(rootA, 'beta'))?.dirty === true, 'member repo data carries dirty=true for beta');

    // The symlink hub stays; the browser phase observes it live via workspaces_changed
    // (two-client sync in the browser direction).

    section('W — legacy worktree hub discovery');
    const alphaWorktree = join(vaneDir, 'alpha');
    const gitIn = (cwd, ...args) => execFile('git', ['-C', cwd, ...args]);
    const vane = byPath.get(vaneDir);
    assert(vane?.hub?.representation === 'worktree' && vane?.members?.length === 2, 'the vane row carries the hub fact and both members');
    const vaneAlpha = vane?.members?.find((m) => m.path === join(rootA, 'alpha'));
    const vaneOmega = vane?.members?.find((m) => m.path === omegaDir);
    assert(
      vaneAlpha?.representation === 'worktree' && vaneAlpha?.worktreePath === alphaWorktree,
      'the worktree member reports its canonical path, representation, and checkout path',
    );
    assert(
      vaneOmega?.representation === 'symlink' && vaneOmega?.worktreePath === undefined && vaneOmega?.nature === 'agent',
      'the Agent member reports symlink representation without a checkout path',
    );
    assert(
      vane?.repos?.some((r) => r.path === join(rootA, 'alpha') && r.worktreePath === alphaWorktree),
      'the member repo reports the nested checkout while keeping the canonical source identity (the detached checkout itself has no branch)',
    );
    assert(vane?.shortcutCount === 1, 'shortcutCount counts symlink members only (the Agent link)');

    section('W — disband_hub guards (dirty, observed conversation, unreachable HEAD) and success with idle-conversation close');
    // Dirty guard: an untracked file rejects before any disk change.
    await writeFile(join(alphaWorktree, 'scratch.txt'), 'uncommitted\n');
    const dirtyDisband = await probeB.send({ type: 'disband_hub', hubPath: vaneDir });
    assert(dirtyDisband.success === false && String(dirtyDisband.error ?? '').includes('uncommitted changes'), 'disband rejects a dirty worktree (user-presentable)');
    assert(
      await stat(join(vaneDir, 'AGENTS.md')).then(
        () => true,
        () => false,
      ),
      'the rejected disband keeps the hub on disk',
    );
    await rm(join(alphaWorktree, 'scratch.txt'), { force: true });

    // Activity guard, observed side: a conversation with a live observer rejects.
    // A dedicated probe holds the observation so the main probes stay free.
    const observerProbe = new WsProbe(port, `pm-probe-c-${randomUUID().slice(0, 8)}`);
    await observerProbe.open();
    const busyOpen = await observerProbe.send({ type: 'open_conversation', workspacePath: vaneDir });
    assert(busyOpen.success === true && Boolean(busyOpen.data?.conversationId), 'a conversation opens inside the hub for the activity guard');
    const busyDisband = await probeB.send({ type: 'disband_hub', hubPath: vaneDir });
    assert(busyDisband.success === false && String(busyDisband.error ?? '').includes('in use'), 'disband rejects while an observed conversation lives in the hub subtree');
    assert(await exists(vaneDir), 'the observed-conversation-rejected hub stays on disk');
    // The observer leaves: the slot stays open but idle and observerless.
    observerProbe.close();

    // Reachability guard: a detached HEAD no branch ref reaches. The idle
    // observerless conversation from the last step is still live here — this
    // disband attempt proves the guard closed it, because the activity check
    // passed and the rejection names the checkout, not the conversation.
    await writeFile(join(alphaWorktree, 'lonely.txt'), 'detached work\n');
    await gitIn(alphaWorktree, 'add', '.');
    await gitIn(alphaWorktree, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', 'lonely detached work');
    const unreachableDisband = await probeB.send({ type: 'disband_hub', hubPath: vaneDir });
    assert(
      unreachableDisband.success === false && String(unreachableDisband.error ?? '').includes('not reachable from a branch ref'),
      'disband rejects a detached HEAD no branch ref reaches',
    );
    assert(await exists(vaneDir), 'the unreachable-rejected hub stays on disk');

    // Branch creation is user-owned: naming the detached commit keeps the work.
    await gitIn(alphaWorktree, 'branch', 'feature/keep');
    // The final disband also closes the idle hub conversation left open above.
    const disbandMark = Date.now();
    const disbandResp = await probeB.send({ type: 'disband_hub', hubPath: vaneDir });
    assert(disbandResp.success === true, 'disband succeeds once HEAD is reachable from a branch ref');
    assert(JSON.stringify(disbandResp.data?.removedWorktreePaths) === JSON.stringify([alphaWorktree]), 'the response lists the removed checkout path');
    assert(!(await exists(vaneDir)), 'the hub directory is gone after disband');
    assert(
      await waitUntil(async () => probeA.eventsSince(disbandMark, 'workspaces_changed').some((e) => (e.event.removedPaths ?? []).includes(vaneDir))),
      'workspaces_changed drops the hub row via removedPaths (two-client sync)',
    );
    const { stdout: keptBranch } = await gitIn(join(rootA, 'alpha'), 'branch', '--list', 'feature/keep');
    assert(keptBranch.includes('feature/keep'), 'disband never deletes the user-created branch');
    const { stdout: alphaBranchAfter } = await gitIn(join(rootA, 'alpha'), 'rev-parse', '--abbrev-ref', 'HEAD');
    const { stdout: alphaStatusAfter } = await gitIn(join(rootA, 'alpha'), 'status', '--porcelain');
    const { stdout: alphaWorktreesAfter } = await gitIn(join(rootA, 'alpha'), 'worktree', 'list', '--porcelain');
    assert(
      alphaBranchAfter.trim() === 'main' && alphaStatusAfter.trim() === '' && !alphaWorktreesAfter.includes(vaneDir),
      'the source repository stays on main, clean, with no stale worktree registration',
    );

    section('W — add_hub_member / remove_hub_member + create_agent_workspace');
    // Wire probes for the membership and Agent creation commands: success paths,
    // duplicate-name rejection, and workspaces_changed deltas carrying members.
    const agentMark = Date.now();
    const agentResp = await probeB.send({
      type: 'create_agent_workspace',
      root: rootA,
      name: 'rho',
      description: 'Wire-probed Agent',
      prompt: 'You are Rho, a wire-probed Agent.',
    });
    assert(agentResp.success === true && agentResp.data?.workspacePath === rhoDir, 'create_agent_workspace returns the created workspace path');
    const rhoConfig = JSON.parse(await readFile(join(rhoDir, '.pimote', 'agent.json'), 'utf8'));
    assert(rhoConfig.name === 'rho' && rhoConfig.description === 'Wire-probed Agent', 'Agent configuration carries the name and description');
    assert((await readFile(join(rhoDir, 'SOUL.md'), 'utf8')) === 'You are Rho, a wire-probed Agent.', 'Agent instructions land in SOUL.md');
    assert(
      await waitUntil(async () =>
        probeA.eventsSince(agentMark, 'workspaces_changed').some((entry) => (entry.event.changed ?? []).some((row) => row.path === rhoDir && row.nature === 'agent' && !row.hub)),
      ),
      'workspaces_changed broadcasts the new Agent row',
    );

    const addMark = Date.now();
    const addResp = await probeB.send({ type: 'add_hub_member', hubPath: westDir, memberPath: rhoDir });
    assert(addResp.success === true, 'add_hub_member accepts a discovered Agent');
    assert((await readlink(join(westDir, 'rho')).catch(() => null)) === rhoDir, 'add_hub_member links the member into the hub workspace');
    const westAfterAdd = await readFile(join(westDir, 'AGENTS.md'), 'utf8');
    assert(westAfterAdd.includes('- rho (Agent)'), 'hub AGENTS.md identifies the linked Agent');
    assert(
      await waitUntil(async () =>
        probeA
          .eventsSince(addMark, 'workspaces_changed')
          .some((entry) =>
            (entry.event.changed ?? []).some((row) => row.path === westDir && (row.members ?? []).some((m) => m.path === rhoDir && m.name === 'rho' && m.nature === 'agent')),
          ),
      ),
      'workspaces_changed carries WorkspaceInfo.members with the new member',
    );

    const dupResp = await probeB.send({ type: 'add_hub_member', hubPath: westDir, memberPath: join(rootA, 'alpha') });
    assert(dupResp.success === false && String(dupResp.error ?? '').includes('Duplicate member name'), 'add_hub_member rejects a duplicate member name (user-presentable)');

    const removeMark = Date.now();
    const removeResp = await probeB.send({ type: 'remove_hub_member', hubPath: westDir, memberPath: rhoDir });
    assert(removeResp.success === true, 'remove_hub_member succeeds');
    assert((await readlink(join(westDir, 'rho')).catch(() => null)) === null, 'remove_hub_member unlinks the hub-side symlink');
    assert(!(await readFile(join(westDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- rho (Agent)'), 'remove_hub_member drops the seeded line');
    assert(
      (await stat(join(rhoDir, 'SOUL.md')).then(
        () => true,
        () => false,
      )) === true,
      'member workspace survives removal',
    );
    assert(
      await waitUntil(async () =>
        probeA
          .eventsSince(removeMark, 'workspaces_changed')
          .some((entry) => (entry.event.changed ?? []).some((row) => row.path === westDir && Array.isArray(row.members) && !row.members.some((m) => m.path === rhoDir))),
      ),
      'workspaces_changed carries the members drop',
    );

    section('W — unscanned-cwd conversation fallback (classifyWorkspace)');
    // Conversations may live in cwds outside the scan roots (voice, takeover,
    // conversation-replacement flows): list/open must work there and serve a
    // synthetic workspace row classified on the fly — without listing or
    // curating the cwd merely because a conversation was opened in it.
    const strayCode = join(sandboxHome, 'stray-code'); // no git, no marker
    const strayAgent = join(sandboxHome, 'stray-agent');
    await mkdir(strayCode, { recursive: true });
    await writeAgent(strayAgent, 'Stray Agent', 'Agent outside the scan roots');
    await seedSession(join(agentDir, 'sessions'), strayCode, 'Conversation in an unscanned cwd', 'Answer from the fallback.');

    const strayConversations = await probeA.send({ type: 'list_conversations', workspacePath: strayCode });
    assert(
      strayConversations.success === true && strayConversations.data.conversations.some((s) => s.firstMessage === 'Conversation in an unscanned cwd'),
      'list_conversations lists conversations in an unscanned cwd',
    );

    const codeOpen = await probeA.send({ type: 'open_conversation', workspacePath: strayCode });
    assert(codeOpen.success === true && Boolean(codeOpen.data?.conversationId), 'open_conversation succeeds in an unscanned plain cwd');
    // The acting connection applies its own open locally: classification
    // arrives in the command response's `workspace` (conversation_opened goes to
    // other clients only).
    const codeWorkspace = codeOpen.data?.workspace;
    assert(
      codeWorkspace?.path === strayCode &&
        codeWorkspace?.name === 'stray-code' &&
        codeWorkspace?.nature === 'code' &&
        codeWorkspace?.agent === undefined &&
        codeWorkspace?.shortcutCount === 0,
      'fallback workspace row: basename name, code nature (no marker, no git), shortcutCount 0',
    );
    assert(
      codeWorkspace?.favorite === false &&
        codeWorkspace?.archived === false &&
        codeWorkspace?.missing === false &&
        Array.isArray(codeWorkspace?.tags) &&
        codeWorkspace?.tags.length === 0,
      'fallback workspace row carries plain defaults (favorite/archived/missing false, tags empty)',
    );

    const agentOpen = await probeA.send({ type: 'open_conversation', workspacePath: strayAgent });
    if (agents) {
      const workspace = agentOpen.data?.workspace;
      assert(
        agentOpen.success && workspace?.nature === 'agent' && workspace.name === 'stray-agent' && workspace.agent?.name === 'Stray Agent',
        'an unscanned Agent opens its own chat with the configured identity',
      );
      await probeA.send({ type: 'close_conversation', conversationId: agentOpen.data?.conversationId });
    } else {
      assert(!agentOpen.success && /embedding/i.test(agentOpen.error), 'an unconfigured Agent does not fall back to a Pi session');
    }

    const afterFallback = await probeA.listWorkspaces({ repin: true });
    assert(
      !afterFallback.data.workspaces.some((f) => f.path === strayCode || f.path === strayAgent),
      'unscanned cwds are never listed merely because a conversation was opened there',
    );
    // Close the fallback conversations: an open profile conversation makes the
    // browser's next viewed-conversation close adopt it instead of returning to
    // the dashboard (the shared per-user open-conversation set).
    await probeA.send({ type: 'close_conversation', conversationId: codeOpen.data?.conversationId });

    section('W — legacy registry read-compat (multiRepo → hubs)');
    // A registry.json written before the rename (legacy `multiRepo` key)
    // must load unchanged — hub membership, overrides, and user tags all
    // survive — and the next write persists curation only.
    const registryPath = join(sandboxHome, '.local', 'state', 'pimote', 'projects', 'registry.json');
    await mkdir(join(sandboxHome, '.local', 'state', 'pimote', 'projects'), { recursive: true });
    await writeFile(
      registryPath,
      JSON.stringify(
        {
          version: 1,
          overrides: {
            [join(rootA, 'beta')]: { favorite: true },
            [join(rootB, 'delta')]: { favorite: true, tags: ['legacy-tag'] },
          },
          multiRepo: [{ path: westDir, name: 'west', memberPaths: [join(rootA, 'alpha'), join(rootA, 'beta')] }],
        },
        null,
        2,
      ),
    );
    await stopPimote(child);
    child = startPimote({ port, sandboxHome, agentDir, configPath, logPath });
    await waitForListening(child, port, logPath);
    probeA.close();
    probeB.close();
    probeA = new WsProbe(port, `pm-probe-a3-${randomUUID().slice(0, 8)}`);
    probeB = new WsProbe(port, `pm-probe-b3-${randomUUID().slice(0, 8)}`);
    await probeA.open();
    await probeB.open();

    const legacyList = await probeA.listWorkspaces();
    const legacyWest = legacyList.data?.workspaces?.find((f) => f.path === westDir);
    assert(legacyWest?.nature === 'code' && legacyWest?.shortcutCount === 2 && legacyWest?.repos?.length === 2, 'legacy multiRepo hub loads: row, member repos, shortcut count');
    const legacyDelta = legacyList.data?.workspaces?.find((f) => f.path === join(rootB, 'delta'));
    assert(
      legacyDelta?.favorite === true && legacyDelta?.tags?.includes('legacy-tag') && legacyDelta?.userTags?.includes('legacy-tag'),
      'legacy overrides load: favorite and removable user tags',
    );
    assert(legacyList.data?.workspaces?.find((f) => f.path === join(rootA, 'beta'))?.favorite === true, 'existing favorite override survives the legacy document');

    // The next mutation drops the obsolete hub list.
    const migrateResp = await probeA.send({ type: 'update_workspace', workspacePath: join(rootA, 'alpha'), addTags: ['migrated'] });
    assert(migrateResp.success === true, 'curation mutation after legacy load succeeds');
    const persisted = JSON.parse(await readFile(registryPath, 'utf8'));
    assert(
      persisted.hubs === undefined && persisted.multiRepo === undefined && persisted.overrides?.[join(rootA, 'alpha')]?.tags?.includes('migrated') === true,
      'the next write persists curation only (hub lists retired — membership lives on disk, DR-064)',
    );
    await probeA.send({ type: 'update_workspace', workspacePath: join(rootA, 'alpha'), removeTags: ['migrated'] });

    section('B — dashboard render (desktop): icons, Agents, sparse scan');
    await browser(['close'], { allowFailure: true });
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${port}/`]);
    await browser(['wait', 3000]);
    const snap = (await browser(['snapshot', '-i'])).stdout;
    assert(snap.includes('button "New"'), 'the navigation header offers the creation menu');
    assert(
      await evalBrowser(`document.querySelectorAll('[role=tree]').length===1 && !!document.querySelector('[role=treeitem][aria-level="2"]')`),
      'Home shows one nested workspace tree',
    );
    for (const workspace of legacyList.data.workspaces.filter((row) => row.nature === 'code')) {
      const name = workspace.name;
      assert((await rowText(workspace.path)).includes(name), `dashboard lists workspace ${name} after virtualized scrolling`);
    }
    await revealWorkspace(join(rootA, 'gamma', 'lib'));
    assert(await evalBrowser(`!!document.querySelector('[role=treeitem][title="gamma"]')`), 'the navigation folder gamma is visible above its workspace');
    assert((await rowIcon(join(rootA, 'beta'))) === 'repository', 'beta renders the repository icon');
    assert((await rowIcon(westDir)) === 'hub', 'west renders the hub icon');
    await browser(['find', 'role', 'button', 'click', '--name', 'Agents', '--exact']);
    const agentRows = 'section[aria-label="Agents"] button[data-home-result]';
    await browser(['wait', `${agentRows}:has-text("Omega")`]);
    const agentNames = () => evalBrowser(`Array.from(document.querySelectorAll('${agentRows}'), (row) => row.innerText).join(' ')`);
    assert((await agentNames()).includes('Fixture Agent without links'), 'the Agent directory shows descriptions');
    await fillSelector('[aria-label="Search agents"]', 'Sigma Agent');
    const filtered = await agentNames();
    assert(filtered.includes('Sigma Agent') && !filtered.includes('Omega'), 'directory search matches Agent display names');
    await browser(['find', 'role', 'button', 'click', '--name', 'Workspaces', '--exact']);
    // Creation has its own wizard, separate from directory curation.
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    const toolbarMenuSnap = (await browser(['snapshot', '-i'])).stdout;
    assert(toolbarMenuSnap.includes('Show archived'), 'toolbar keeps the curation menu (Show archived)');
    assert(!toolbarMenuSnap.includes('Create hub'), 'the toolbar menu no longer hosts hub creation (wizard-only)');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);
    await browser(['press', '/']);
    assert(await evalBrowser(`document.activeElement.matches('${WORKSPACE_INPUT}')`), '/ focuses workspace search');

    // west was created by client B before this browser loaded, so it is
    // part of the connection's initial pinned order.
    const westText = await rowText(westDir);
    assert(westText.includes('west') && !westText.includes('alpha') && !westText.includes('beta'), 'Home shows the hub without listing its members');

    // Live broadcast INTO the browser: client A (probe) favorites a workspace;
    // the dashboard re-renders without a reload.
    await probeA.send({ type: 'update_workspace', workspacePath: join(rootA, 'gamma', 'lib'), favorite: true });
    await revealWorkspace(join(rootA, 'gamma', 'lib'));
    assert(await waitUntil(() => starOnRow(join(rootA, 'gamma', 'lib'))), 'favorite made by client A appears live in the browser (workspaces_changed re-render)');

    await browser(['screenshot', join(shotsDir, '01-dashboard.png')], { allowFailure: true });

    section('B — new-conversation dialog search (coding workspaces only)');
    await browser(['click', '[data-rotation-rail] button[aria-label="New"]']);
    await browser(['find', 'role', 'menuitem', 'click', '--name', 'New conversation…', '--exact']);
    const picker = '[role="dialog"] input[role="combobox"][aria-label="Search workspaces"]';
    const options = '[role="dialog"] [role="listbox"][aria-busy="false"] [role="option"]';
    await browser(['fill', picker, 'alp']);
    await browser(['wait', `${options}:has-text("alpha")`]);
    const optionText = () => evalBrowser(`Array.from(document.querySelectorAll('${options}'), option => option.innerText).join(' ')`);
    const searchText = await optionText();
    assert(searchText.includes('alpha') && !searchText.includes('delta'), 'picker keeps matching workspace alpha and filters out delta');
    await browser(['fill', picker, 'launch checklist']);
    await browser(['wait', '[role="dialog"] [role="listbox"][aria-busy="false"]']);
    assert(!(await optionText()).includes('launch checklist'), 'the New… picker does not offer matching conversations');
    await browser(['fill', picker, 'Sigma Agent']);
    await browser(['wait', '[role="dialog"] [role="listbox"][aria-busy="false"]']);
    assert(!(await optionText()).includes('Sigma Agent'), 'Agent homes are not coding conversation destinations');
    await browser(['screenshot', join(shotsDir, '02-search.png')], { allowFailure: true });
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    section('B — new conversation from a workspace (journey 1) + warm cache');
    await revealWorkspace(join(rootA, 'alpha'));
    await browser(['click', `[data-workspace-path="${join(rootA, 'alpha')}"]`]);
    await browser(['click', 'button[aria-label="New conversation in alpha"]']);
    assert(await waitForConversationSurface(), 'New conversation in alpha opens the conversation and selects it in the rail');
    assert(await evalBrowser(`Boolean(document.querySelector('[aria-label="Edit workspace AGENTS.md"]'))`), 'conversation StatusBar visible');
    assert(await closeViewedConversation(), 'Close conversation returns to Home');
    assert((await rowText(join(rootA, 'beta'))).includes('beta'), 'warm cache: workspace list survives conversation navigation without a reload');
    // The primary's open count follows changes from another client.
    const betaOpen = await probeA.send({ type: 'open_conversation', workspacePath: join(rootA, 'beta') });
    await revealWorkspace(join(rootA, 'beta'));
    const betaActive = await waitUntil(() =>
      evalBrowser(`Boolean(document.querySelector('[data-workspace-path="${join(rootA, 'beta')}"]')?.closest('.group')?.querySelector('[title^="1 open conversation"]'))`),
    );
    assert(betaActive, 'beta row shows the conversation opened by another client');
    // Close the probe's beta conversation now: an open profile conversation would make
    // the browser's next viewed-conversation close adopt it instead of returning
    // to the dashboard (the shared per-user open-conversation set).
    await probeA.send({ type: 'close_conversation', conversationId: betaOpen.data?.conversationId });

    section('B — resume fabricated conversation (journey 1/2 settled half)');
    // One row tap expands the workspace to its full conversation history.
    await revealWorkspace(join(rootA, 'alpha'));
    await browser(['click', await revealHomeConversation(browser, join(rootA, 'alpha'), 'launch checklist')]);
    assert(await waitForConversationSurface(), 'the fabricated conversation reopens from primary history');
    await browser(['wait', '--text', 'Fuel the rocket']);
    const resumeText = String(await evalBrowser('document.body.innerText'));
    assert(resumeText.includes('What is the launch checklist?'), 'resume renders the fabricated user message');
    assert(resumeText.includes('Fuel the rocket'), 'resume renders the fabricated assistant message');
    await browser(['screenshot', join(shotsDir, '03-resume.png')], { allowFailure: true });
    await closeViewedConversation();

    section('B — favorite + reload persistence (reconnect refetch)');
    await revealWorkspace(join(rootA, 'alpha'));
    assert(await openRowMenu(join(rootA, 'alpha')), 'alpha management menu opens');
    assert(await clickMenuItem('Favorite'), 'alpha offers Favorite');
    assert(await waitUntil(() => starOnRow(join(rootA, 'alpha'))), 'alpha star toggled to favorite');
    await browser(['reload']);
    await browser(['wait', 2500]);
    assert(await starOnRow(join(rootA, 'alpha')), 'favorite survives reload');
    const favoriteOrder = await evalBrowser(`(() => {
      const siblings = Array.from(document.querySelectorAll('[role=treeitem][aria-level="2"] [data-workspace-path]'));
      const alpha = siblings.findIndex(row => row.getAttribute('data-workspace-path') === ${JSON.stringify(join(rootA, 'alpha'))});
      return alpha >= 0 && siblings.slice(0,alpha).every(row=>row.closest('.group')?.querySelector('[aria-label="Favorite"]'));
    })()`);
    assert(favoriteOrder === true, 'favorite sorts before non-favorites in its folder');

    section('B — tags (add, search, persist, remove)');
    assert(await openRowMenu(join(rootA, 'alpha')), 'alpha management menu opens');
    assert(await clickMenuItem('Add tag…'), 'alpha offers Add tag…');
    await fillSelector('[role="dialog"] input[placeholder="Tag name"]', 'client-work');
    await clickDialogButton('Add tag');
    await browser(['wait', 800]);
    assert((await rowText(join(rootA, 'alpha'))).includes('client-work'), 'tag chip renders on the workspace row');
    await browser(['fill', WORKSPACE_INPUT, 'client-work']);
    await browser(['wait', 'button[data-home-result]:has-text("alpha")']);
    assert(await waitUntil(async () => (await rowRenderedNow(join(rootA, 'alpha'))) && !(await rowRenderedNow(join(rootA, 'beta')))), 'tag search narrows the directory to alpha');
    await browser(['click', 'button[aria-label="Clear search"]']);
    // Reload persistence
    await browser(['reload']);
    await browser(['wait', 2500]);
    assert((await rowText(join(rootA, 'alpha'))).includes('client-work'), 'tag survives reload');
    // Remove via chip ×
    await revealWorkspace(join(rootA, 'alpha'));
    await evalBrowser(`(() => { const x = document.querySelector('button[aria-label="Remove tag client-work"]'); if (!x) return false; x.click(); return true; })()`);
    await browser(['wait', 800]);
    assert(!(await rowText(join(rootA, 'alpha'))).includes('client-work'), 'tag removal via chip x works');
    // Source-contributed tags are not user-removable.
    const sourceRowText = await rowText(sourceRepoDir);
    assert(sourceRowText.includes('from-source'), 'source tag chip renders on the source row');
    const removableSourceTag = await evalBrowser(`Boolean(document.querySelector('button[aria-label="Remove tag from-source"]'))`);
    assert(removableSourceTag === false, 'source-contributed tags carry no remove affordance');

    section('B — archive / show-archived');
    await revealWorkspace(deepRepoDir);
    await probeA.send({ type: 'update_workspace', workspacePath: deepRepoDir, archived: true });
    const archivedRows = await probeA.listWorkspaces({ includeArchived: true });
    assert(archivedRows.data.workspaces.find((row) => row.path === deepRepoDir)?.archived === true, 'explicit includeArchived window includes the archived row');
    const activeRows = await probeA.listWorkspaces({ includeArchived: false });
    assert(!activeRows.data.workspaces.some((row) => row.path === deepRepoDir), 'explicit active-only windows exclude the archived row');
    let deepHidden = false;
    for (let i = 0; i < 20; i++) {
      await wait(300);
      deepHidden = (await evalBrowser(`Boolean(document.querySelector('[data-workspace-path="' + ${JSON.stringify(deepRepoDir)} + '"]'))`)) === false;
      if (deepHidden) {
        break;
      }
    }
    assert(deepHidden === true, 'archived workspace hidden by default (workspaces_changed applied)');
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    const showArchivedClicked = await clickMenuItem('Show archived');
    assert(showArchivedClicked === true, 'toolbar exposes Show archived');
    await browser(['wait', 800]);
    const deepBadge = await rowText(deepRepoDir);
    assert(deepBadge.includes('Archived'), 'show-archived reveals the workspace with an Archived badge');
    await browser(['screenshot', join(shotsDir, '04-archived.png')], { allowFailure: true });
    await probeA.send({ type: 'update_workspace', workspacePath: deepRepoDir, archived: false });
    await wait(1200);
    assert(!(await rowText(deepRepoDir)).includes('Archived'), 'unarchive removes the badge');
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    await clickMenuItem('Hide archived');
    await browser(['wait', 600]);

    section('B — create workspace wizard: repository flow (mkdir + git init + AGENTS.md stub)');
    assert((await openCreationWizard()) === true, 'Create workspace dialog opens with the creation wizard');
    assert((await clickWizardKind('repository')) === true, 'wizard kind row exposes the repository kind button');
    assert(await pickWizardRoot(rootA), 'wizard lists the configured roots; root A picked');
    assert((await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'epsilon')) === true, 'identity step accepts the workspace name');
    assert((await clickDialogButton('Next')) === true, 'identity step advances with Next');
    assert((await textStepTitle()) === 'Vision', 'repository text step is titled Vision');
    assert((await clickDialogButton('Create')) === true, 'skippable text step: Create without a vision body');
    assert((await waitForConversationSurface()) === true, 'repository flow opens the new conversation');
    await closeViewedConversation();
    assert((await rowText(epsilon)).includes('epsilon'), 'created workspace appears in the dashboard');
    const epsilonGit = await stat(join(epsilon, '.git')).then(
      () => true,
      () => false,
    );
    assert(epsilonGit, 'epsilon/.git exists on disk (mkdir + git init)');
    const epsilonAgents = await readFile(join(epsilon, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(epsilonAgents.startsWith('# epsilon\n'), 'epsilon/AGENTS.md exists with its seeded heading stub');

    section('B — New agent');
    await browser(['click', 'button[aria-label="New"]']);
    await browser(['find', 'role', 'menuitem', 'click', '--name', 'New agent']);
    await browser(['wait', '[role="dialog"] select']);
    await pickWizardRoot(rootA);
    await fillSelector('[role="dialog"] input[placeholder="Agent name"]', 'nova');
    await fillSelector('[role="dialog"] input[placeholder="Description (optional)"]', 'Wizard-seeded Agent');
    assert((await clickDialogButton('Next')) === true, 'Agent identity advances to SOUL.md');
    assert((await textStepTitle()) === 'SOUL.md', 'Agent creation edits SOUL.md');
    await fillSelector('[role="dialog"] textarea', 'You are Nova, the wizard-seeded guide.');
    assert((await clickDialogButton('Create')) === true, 'Create saves the Agent');
    if (agents) {
      assert((await waitForConversationSurface()) === true, 'Agent creation opens its direct chat');
      await closeViewedConversation();
    } else {
      await browser(['wait', '[role="dialog"] p:has-text("embedding")']);
      await browser(['press', 'Escape']);
    }
    assert((await readFile(join(novaDir, 'SOUL.md'), 'utf8')) === 'You are Nova, the wizard-seeded guide.', 'SOUL.md stores instructions verbatim');
    const novaConfig = JSON.parse(await readFile(join(novaDir, '.pimote', 'agent.json'), 'utf8'));
    assert(novaConfig.name === 'nova' && novaConfig.description === 'Wizard-seeded Agent', 'Agent configuration carries the name and description');

    section('B — create workspace wizard: hub flow (symlinks + managed block)');
    assert((await openCreationWizard()) === true, 'Create workspace dialog opens for the hub flow');
    assert((await clickWizardKind('hub')) === true, 'wizard kind row exposes the hub kind button');
    await pickWizardRoot(rootA);
    await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'kappa');
    assert((await clickDialogButton('Next')) === true, 'hub identity advances to the member step');
    assert((await clickDialogWorkspaceRow(join(rootA, 'alpha'))) === 1, 'member picker offers alpha');
    assert((await clickDialogWorkspaceRow(join(rootB, 'delta'))) === 1, 'member picker offers delta');
    assert((await clickDialogButton('Next')) === true, 'member step advances with the chosen members');
    await fillSelector('[role="dialog"] textarea', 'Shared hub for the kappa workstream.');
    assert((await textStepTitle()) === 'Vision', 'hub text step is titled Vision');
    assert((await clickDialogButton('Create')) === true, 'hub flow creates from the Vision text step');
    assert((await waitForConversationSurface()) === true, 'hub flow opens the new conversation');
    await closeViewedConversation();
    assert((await readlink(join(kappaDir, 'alpha')).catch(() => null)) === join(rootA, 'alpha'), 'hub symlink points at alpha');
    assert((await readlink(join(kappaDir, 'delta')).catch(() => null)) === join(rootB, 'delta'), 'hub symlink points at delta');
    const kappaAgents = await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(kappaAgents.includes('Shared hub for the kappa workstream.'), 'Vision text lands as the hub AGENTS.md body');
    assert(kappaAgents.includes('<!-- pimote:members (managed block) -->') && kappaAgents.includes('<!-- /pimote:members -->'), 'hub AGENTS.md carries the managed block markers');
    assert(
      kappaAgents.includes('- alpha (code): read nested AGENTS.md for context.') && kappaAgents.includes('- delta (code): read nested AGENTS.md for context.'),
      'managed block seeds the exact code link lines',
    );

    section('B — Manage members… (add/remove: symlink + seeded line + member survives)');
    assert((await openRowMenu(kappaDir)) === true, 'row context menu opens on the kappa hub row');
    assert((await clickMenuItem('Manage members…')) === true, 'hub row menu exposes Manage members…');
    await browser(['wait', 400]);
    const membersDialogText = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(membersDialogText.includes('a hub is a workspace composed of shortcuts to its members'), 'members dialog carries the one comprehension header line');
    assert(
      (await evalBrowser(`Boolean(document.querySelector('[role="dialog"] button[aria-label="Remove alpha"]'))`)) === true,
      'members dialog lists current members with remove buttons',
    );
    assert((await clickDialogWorkspaceRow(omegaDir)) === 1, 'add picker offers the discovered Agent omega');
    assert(
      await waitUntil(
        async () =>
          (await readlink(join(kappaDir, 'omega')).catch(() => null)) === omegaDir &&
          (await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- omega (Agent)'),
      ),
      'add seeds the hub symlink and the exact Agent link line',
    );
    assert(
      (await evalBrowser(`(() => { const b = document.querySelector('[role="dialog"] button[aria-label="Remove omega"]'); if (!b) return false; b.click(); return true; })()`)) ===
        true,
      'member row exposes the remove button',
    );
    assert(
      await waitUntil(
        async () =>
          (await readlink(join(kappaDir, 'omega')).catch(() => null)) === null &&
          !(await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- omega (Agent)'),
      ),
      'remove drops the hub symlink and the seeded line',
    );
    const omegaSurvives = await stat(join(omegaDir, 'SOUL.md')).then(
      () => true,
      () => false,
    );
    assert(omegaSurvives, 'member workspace survives removal');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    assert((await rowText(onyxDir)).includes('onyx'), 'the worktree hub row renders on the dashboard');

    section('B — worktree hub members dialog (representations + edits)');
    assert((await openRowMenu(onyxDir)) === true, 'row context menu opens on the worktree hub row');
    assert((await clickMenuItem('Manage members…')) === true, 'worktree hub row menu exposes Manage members…');
    await browser(['wait', 400]);
    const wtDialogText = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(wtDialogText.includes('Code members use detached worktrees here; Agents use symlinks'), 'the members dialog intro describes the worktree layout');
    assert(wtDialogText.includes('· detached worktree'), 'the worktree member line reports its representation');
    assert(wtDialogText.includes(join(onyxDir, 'alpha')), 'the worktree member line shows the nested checkout path');
    assert(wtDialogText.includes('· symlink'), 'the Agent member line reports symlink representation');
    assert(wtDialogText.includes('Code members join as detached worktrees.'), 'the add picker states the layout new code members get');
    // Representation-aware edit: a code member detaches, an Agent symlinks.
    assert((await clickDialogWorkspaceRow(join(rootB, 'delta'))) === 1, 'add picker offers the repository delta');
    assert(
      await waitUntil(
        async () =>
          (await lstat(join(onyxDir, 'delta', '.git')).then(
            (s) => s.isFile(),
            () => false,
          )) === true && (await readFile(join(onyxDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- delta (code): read nested AGENTS.md for context.'),
      ),
      'adding a code member to a worktree hub detaches it (worktree + seeded line)',
    );
    const deltaDialogText = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(deltaDialogText.includes(join(onyxDir, 'delta')), 'the dialog lists the new worktree member with its checkout path');
    assert(
      (await evalBrowser(`(() => { const b = document.querySelector('[role="dialog"] button[aria-label="Remove delta"]'); if (!b) return false; b.click(); return true; })()`)) ===
        true,
      'the worktree member row exposes its remove button',
    );
    assert(
      await waitUntil(async () => !(await exists(join(onyxDir, 'delta'))) && !(await readFile(join(onyxDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- delta (code):')),
      'removing the code member deletes its checkout and seeded line',
    );
    const { stdout: deltaStatusAfterRemove } = await execFile('git', ['-C', join(rootB, 'delta'), 'status', '--porcelain']);
    assert(deltaStatusAfterRemove.trim() === '', 'the removed worktree member leaves its source checkout clean');
    assert((await clickDialogWorkspaceRow(rhoDir)) === 1, 'add picker offers the Agent rho');
    assert(await waitUntil(async () => (await readlink(join(onyxDir, 'rho')).catch(() => null)) === rhoDir), 'adding an Agent member to a worktree hub still symlinks it');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    section('B — guarded worktree disband from the dashboard (UI)');
    // Symlink hubs offer no disband item: the lifecycle is worktree-only.
    assert((await openRowMenu(westDir)) === true, 'row context menu opens on the symlink hub row');
    const westMenuText = String(
      await evalBrowser(
        `(() => Array.from(document.querySelectorAll('[role="menuitem"], [data-slot="context-menu-item"], [data-slot="dropdown-menu-item"]')).map((i) => i.textContent ?? '').join('\\n'))()`,
      ),
    );
    assert(westMenuText.includes('Manage members…'), 'the symlink hub menu opened with its membership item');
    assert(!westMenuText.includes('Disband worktree hub'), 'symlink hub rows offer no disband item');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    // Dirty guard through the dialog: the blocking state stays visible.
    assert(
      await waitUntil(async () => ((await probeA.listWorkspaces({ repin: true })).data.workspaces.find((f) => f.path === onyxDir)?.activeConversationCount ?? 1) === 0, 10_000),
      'the hub is idle before the guarded disband journey',
    );
    await writeFile(join(onyxDir, 'alpha', 'uncommitted.txt'), 'uncommitted\n');
    assert((await openRowMenu(onyxDir)) === true, 'row context menu opens on the worktree hub row');
    assert((await clickMenuItem('Disband worktree hub…')) === true, 'worktree hub row menu exposes Disband worktree hub…');
    await browser(['wait', 500]);
    const disbandDialog = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(disbandDialog.includes('Disband onyx?'), 'the disband confirmation dialog names the hub');
    assert(disbandDialog.includes('does not merge or delete branches'), 'the confirmation states branch preservation');
    assert(disbandDialog.includes('reachable from a local or remote-tracking branch'), 'the confirmation states the reachability guard');
    assert((await clickDialogButton('Disband')) === true, 'the dialog offers the destructive Disband button');
    const dirtyAlert = await waitUntil(
      async () =>
        String(await evalBrowser(`(() => { const a = document.querySelector('[role="dialog"] p[role="alert"]'); return a ? a.textContent : ''; })()`)).includes(
          'uncommitted changes',
        ),
      8000,
    );
    assert(dirtyAlert, 'a dirty worktree lists its blocking state in the dialog');
    assert(await exists(onyxDir), 'the rejected disband keeps the hub on disk');
    assert((await clickDialogButton('Cancel')) === true, 'cancel leaves the hub in place');
    await browser(['wait', 300]);
    await rm(join(onyxDir, 'alpha', 'uncommitted.txt'), { force: true });

    // Activity guard through the dialog: a live conversation in the hub blocks.
    const onyxOpen = await probeA.send({ type: 'open_conversation', workspacePath: onyxDir });
    assert(onyxOpen.success === true && Boolean(onyxOpen.data?.conversationId), 'a conversation opens in the hub for the activity-guard journey');
    assert((await openRowMenu(onyxDir)) === true, 'the row menu reopens for the activity-guard attempt');
    assert((await clickMenuItem('Disband worktree hub…')) === true, 'the disband item reopens the dialog');
    await browser(['wait', 400]);
    assert((await clickDialogButton('Disband')) === true, 'the disband attempt reaches the server');
    const busyAlert = await waitUntil(
      async () => String(await evalBrowser(`(() => { const a = document.querySelector('[role="dialog"] p[role="alert"]'); return a ? a.textContent : ''; })()`)).includes('in use'),
      8000,
    );
    assert(busyAlert, 'a live hub conversation blocks disband with the in-use error');
    await probeA.send({ type: 'close_conversation', conversationId: onyxOpen.data.conversationId });
    assert(
      await waitUntil(async () => ((await probeA.listWorkspaces({ repin: true })).data.workspaces.find((f) => f.path === onyxDir)?.activeConversationCount ?? 1) === 0, 10_000),
      'the hub conversation released before the retry',
    );
    // The dialog stayed open; the same Disband button retries and succeeds
    // once the hub conversation closed.
    assert((await clickDialogButton('Disband')) === true, 'retrying disband after the hub conversation closed');
    const rowGone = await waitUntil(async () => !(await probeA.listWorkspaces({ repin: true })).data.workspaces.some((f) => f.path === onyxDir), 10_000);
    assert(rowGone, 'the disbanded hub row leaves the workspace listing');
    assert(!(await exists(onyxDir)), 'the hub directory is gone after the UI disband');
    assert(await exists(omegaDir), 'disband never follows member symlinks (the Agent survives)');
    const { stdout: onyxAlphaStatus } = await execFile('git', ['-C', join(rootA, 'alpha'), 'status', '--porcelain']);
    const { stdout: onyxAlphaBranch } = await execFile('git', ['-C', join(rootA, 'alpha'), 'rev-parse', '--abbrev-ref', 'HEAD']);
    const { stdout: onyxAlphaWorktrees } = await execFile('git', ['-C', join(rootA, 'alpha'), 'worktree', 'list', '--porcelain']);
    assert(
      onyxAlphaStatus.trim() === '' && onyxAlphaBranch.trim() === 'main' && !onyxAlphaWorktrees.includes(onyxDir),
      'the guarded disband leaves the canonical source on main, clean, with no stale worktree registration',
    );

    section('B — Archive workspace / Restore workspace (workspace curation only)');
    // Exercise on alpha: its fabricated conversation record is a real persisted
    // record (wizard-opened conversations stay empty and write no jsonl).
    const alphaDir = join(rootA, 'alpha');
    const conversationsBefore = await probeA.send({ type: 'list_conversations', workspacePath: alphaDir });
    const conversationIdsBefore = (conversationsBefore.data?.conversations ?? []).map((s) => s.id).sort();
    assert(
      conversationIdsBefore.length > 0 && (conversationsBefore.data?.conversations ?? []).every((s) => s.archived !== true),
      'alpha conversation records start present and unarchived',
    );
    assert((await openRowMenu(alphaDir)) === true, 'row context menu opens on alpha');
    assert((await clickMenuItem('Archive workspace')) === true, 'row menu exposes Archive workspace');
    let alphaHidden = false;
    for (let i = 0; i < 20; i++) {
      await wait(300);
      alphaHidden = (await rowRenderedNow(alphaDir)) === false;
      if (alphaHidden) {
        break;
      }
    }
    assert(alphaHidden, 'archived row hides from the default dashboard');
    const activeAfterArchive = await probeA.listWorkspaces({ includeArchived: false });
    assert(!activeAfterArchive.data.workspaces.some((row) => row.path === alphaDir), 'active windows exclude the archived row');
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    assert((await clickMenuItem('Show archived')) === true, 'toolbar exposes Show archived');
    await browser(['wait', 800]);
    assert((await rowText(alphaDir)).includes('Archived'), 'show-archived reveals alpha with an Archived badge');
    assert((await openRowMenu(alphaDir)) === true, 'archived row menu opens');
    assert((await clickMenuItem('Restore workspace')) === true, 'archived row menu exposes Restore workspace');
    assert(await waitUntil(async () => !(await rowText(alphaDir)).includes('Archived')), 'restore clears the Archived badge');
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    await clickMenuItem('Hide archived');
    await browser(['wait', 600]);
    assert((await rowText(alphaDir)).includes('alpha'), 'restored row stays visible without show-archived');
    const conversationsAfter = await probeA.send({ type: 'list_conversations', workspacePath: alphaDir });
    const conversationIdsAfter = (conversationsAfter.data?.conversations ?? []).map((s) => s.id).sort();
    assert(
      JSON.stringify(conversationIdsAfter) === JSON.stringify(conversationIdsBefore) && (conversationsAfter.data?.conversations ?? []).every((s) => s.archived !== true),
      'workspace archive/restore leaves conversation records unarchived and unchanged',
    );

    section('B — source hooks: missing source repo provisions on open');
    assert((await rowText(sourceRepoDir)).includes('source-repo'), 'missing source repo renders as a workspace row');
    const missingTitle = await evalBrowser(
      `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(sourceRepoDir)} + '"]'); return s?.closest('button')?.getAttribute('title') ?? ''; })()`,
    );
    assert(missingTitle === 'Open — its source will create this workspace', 'missing workspace row carries the source-creation title');
    const sourceRowClicked = await evalBrowser(
      `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(sourceRepoDir)} + '"]'); if (!s) return false; s.closest('button').click(); return true; })()`,
    );
    assert(sourceRowClicked === true, 'clicking the missing row attempts the open');
    let provisioned = false;
    for (let i = 0; i < 20; i++) {
      await wait(400);
      provisioned = await stat(join(sourceRepoDir, '.git')).then(
        () => true,
        () => false,
      );
      if (provisioned) {
        break;
      }
    }
    assert(provisioned, 'onWorkspaceOpen hook provisioned the missing repo (mkdir + git init)');
    const hookRan = await readFile(hookLog, 'utf8').then(
      (text) => text.split('\n').includes(sourceRepoDir),
      () => false,
    );
    assert(hookRan, 'onWorkspaceOpen hook ran for the opened workspace path');
    const listAfterHook = await probeA.listWorkspaces({ repin: true });
    assert(listAfterHook.data.workspaces.find((f) => f.path === sourceRepoDir)?.missing === false, 'provisioned repo no longer reports missing');
    assert(await waitForConversationSurface(), 'opening the missing source reaches the conversation');
    await closeViewedConversation();

    section('B — manager chat: streamed response (live LLM)');
    if (agents) {
      await browser(['fill', MANAGER_INPUT, 'Reply with exactly: PONG']);
      await browser(['wait', 'button[aria-label="Send"]:enabled']);
      await browser(['press', 'Enter']);
      // Catch the working state (Abort button) early.
      let sawAbort = false;
      for (let i = 0; i < 12; i++) {
        await wait(250);
        const aborting = await evalBrowser(`Boolean(document.querySelector('button[title="Abort"]'))`);
        if (aborting === true) {
          sawAbort = true;
          break;
        }
      }
      soft(sawAbort, 'Send swaps to Abort while the manager is working', 'local model answered too fast to observe');
      assert(await waitForConversationSurface(), 'Enter in the Manager composer opens Manager on the ordinary conversation surface');
      let replied = false;
      for (let i = 0; i < 90; i++) {
        await wait(1000);
        // Assistant text only — the user's own prompt contains "PONG".
        const pong = await evalBrowser(`/PONG/i.test(Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' '))`);
        if (pong === true) {
          replied = true;
          break;
        }
        const stillWorking = await evalBrowser(`Boolean(document.querySelector('button[title="Abort"]'))`);
        if (stillWorking !== true && i > 8) {
          break;
        }
      }
      soft(replied, 'manager streams a reply containing PONG', 'local model unreachable or slow — see server log');
      await browser(['screenshot', join(shotsDir, '07-manager-reply.png')], { allowFailure: true });
      const managerRoot = join(sandboxHome, '.local', 'state', 'pimote', 'manager');
      assert(await exists(join(managerRoot, '.pimote', 'agent')), 'Manager keeps private state in its Agent home');
    } else {
      console.log('  ⊝ manager LLM journey skipped — PM_AGENTS_CONFIG not set');
      softFailures.push('manager LLM (PM_AGENTS_CONFIG not set)');
    }

    section('B — manager tool use (pimote_find_workspaces through the ports)');
    if (agents) {
      const listNow = await probeA.listWorkspaces({ includeArchived: true, repin: true });
      const expectedCount = listNow.data.workspaces.length;
      await sendConversationPrompt('Call the pimote_find_workspaces tool now. After it returns, reply with ONLY the number of workspaces, nothing else.');
      let sawToolCall = false;
      let answer = null;
      for (let i = 0; i < 90; i++) {
        await wait(1000);
        const state = await evalBrowser(
          `(() => {
            const assistant = Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ');
            const toolNames = Array.from(document.querySelectorAll('.tool-block .tool-name')).map((e) => e.textContent.trim());
            return { toolCall: toolNames.includes('pimote_find_workspaces'), assistant, tail: document.body.innerText.slice(-400) };
          })()`,
        );
        if (state?.toolCall) {
          sawToolCall = true;
        }
        if (state && !state.tail.includes('Abort')) {
          const numbers = String(state.assistant ?? '').match(/\d+/g);
          const lastNumber = numbers?.at(-1);
          if (lastNumber !== undefined) {
            answer = Number(lastNumber);
          }
          if (answer !== null && (state.toolCall || i > 30)) {
            break;
          }
        }
      }
      soft(sawToolCall, 'manager rendered a pimote_find_workspaces tool call', 'model chose not to call the tool');
      soft(answer === expectedCount, `manager answered the workspace count (${answer} vs expected ${expectedCount})`, 'model reply unparseable or wrong');
      await browser(['screenshot', join(shotsDir, '08-manager-tool.png')], { allowFailure: true });
    }

    section('B — manager tool use (pimote_find_workspaces nature filter)');
    if (agents) {
      await sendConversationPrompt('Call the pimote_find_workspaces tool now with nature "agent". After it returns, reply with ONLY the word LISTDONE, nothing else.');
      let sawListCall = false;
      let listDone = false;
      for (let i = 0; i < 90; i++) {
        await wait(1000);
        const state = await evalBrowser(
          `(() => {
            // Role-scoped: the user's own prompt names the tool and LISTDONE.
            const assistant = Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ');
            const toolNames = Array.from(document.querySelectorAll('.tool-block .tool-name')).map((e) => e.textContent.trim());
            return { toolCall: toolNames.includes('pimote_find_workspaces'), done: /LISTDONE/.test(assistant), tail: document.body.innerText.slice(-400) };
          })()`,
        );
        if (state?.toolCall) {
          sawListCall = true;
        }
        if (state?.done) {
          listDone = true;
          break;
        }
        if (state && !state.tail.includes('Abort') && i > 30) {
          break;
        }
      }
      soft(sawListCall, 'manager rendered a pimote_find_workspaces tool call', 'model chose not to call the tool');
      soft(listDone, 'manager answered from the nature-filtered rows (LISTDONE)', 'model reply unparseable or missing');
      await browser(['screenshot', join(shotsDir, '08b-manager-agents.png')], { allowFailure: true });
    }

    section('B — manager abort');
    if (agents) {
      await sendConversationPrompt('Count from 1 to 300 slowly, writing every number on its own line. Do not stop early.');
      let abortClicked = false;
      for (let i = 0; i < 40; i++) {
        await wait(500);
        const working = await evalBrowser(`Boolean(document.querySelector('button[title="Abort"]'))`);
        if (working === true) {
          await evalBrowser(`(() => { const b = document.querySelector('button[title="Abort"]'); if (!b) return false; b.click(); return true; })()`);
          abortClicked = true;
          break;
        }
      }
      assert(abortClicked, 'abort flow: Abort button appeared and was clicked');
      // The toolbar renders Send only with a non-empty draft, so idle-after-
      // abort reads as the Abort control clearing.
      let idleAgain = false;
      for (let i = 0; i < 20; i++) {
        await wait(500);
        const working = await evalBrowser(`Boolean(document.querySelector('button[title="Abort"]'))`);
        if (working === false) {
          idleAgain = true;
          break;
        }
      }
      assert(idleAgain, 'abort returns the manager to idle (Abort clears)');
      if (abortClicked && idleAgain) {
        // Numeric tokens across the page: the rest of the dashboard is static
        // over the window, so a frozen count means the stream stopped.
        const countNumbers = () => evalBrowser(`(document.body.innerText.match(/\\b\\d+\\b/g) ?? []).length`);
        await wait(1500);
        const n1 = Number(await countNumbers());
        await wait(3000);
        const n2 = Number(await countNumbers());
        assert(n1 === n2, `run stopped after abort (stream frozen at ${n1} numbers)`);
      }
    }

    section('B — manager conversation persists across connections (reload reattach)');
    // Conversations are server-owned: reload drops only the viewer, and the
    // reconnect restores the same persisted transcript. Needs an admitted
    // manager prompt, so it runs only with a reachable local model.
    if (agents) {
      await browser(['reload']);
      await browser(['wait', 3000]);
      const restoredText = String(await evalBrowser(`Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ')`));
      assert(/PONG/i.test(restoredText), 'reconnect restores the same manager transcript (persisted, not ephemeral)');
    }

    if (agents) {
      section('B — disconnect during a run keeps processing (reconnect mid-run)');
      await sendConversationPrompt('Count from 1 to 30, one number per line, no other text. Do not stop early.');
      await wait(2500);
      await browser(['reload']);
      await browser(['wait', 2000]);
      let countCompleted = false;
      for (let i = 0; i < 30; i++) {
        await wait(1000);
        const assistant = String(await evalBrowser(`Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ')`));
        if (/\b30\b/.test(assistant)) {
          countCompleted = true;
          break;
        }
      }
      soft(countCompleted, 'run keeps processing while the viewer is gone; reconnect shows its output', 'local model slow or refused the count');
    }

    section('B — reopening Manager');
    if (agents) {
      await closeViewedConversation();
      assert(await openManagerChat(), 'the Agent directory reopens Manager');
      const resumedText = String(await evalBrowser(`Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ')`));
      assert(/PONG/i.test(resumedText), 'Manager resumes its transcript');
      await browser(['screenshot', join(shotsDir, '07b-manager-history.png')], { allowFailure: true });
      await closeViewedConversation();
    }

    section('B — manager workspace tools (create_workspace kind agent → workspaces_changed)');
    if (agents) {
      const agentName = 'zeta-guide';
      const agentPathC = join(await realpath(rootA), agentName);
      assert(await openManagerChat(), 'Manager reopens for the Agent tool run');
      await sendConversationPrompt(
        `Call the pimote_create_workspace tool now with kind "agent", name "${agentName}", parentPath ${JSON.stringify(rootA)}, description "Agent created through the manager chat". ` +
          'Then reply with ONLY the word CREATED, nothing else.',
      );
      let sawCreateCall = false;
      for (let i = 0; i < 90; i++) {
        await wait(1000);
        const state = await evalBrowser(
          `(() => {
            const assistant = Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ');
            const toolNames = Array.from(document.querySelectorAll('.tool-block .tool-name')).map((e) => e.textContent.trim());
            return { toolCall: toolNames.includes('pimote_create_workspace'), done: /CREATED/.test(assistant), tail: document.body.innerText.slice(-400) };
          })()`,
        );
        if (state?.toolCall) {
          sawCreateCall = true;
        }
        if (state?.done) {
          break;
        }
        if (state && !state.tail.includes('Abort') && i > 30) {
          break;
        }
      }
      soft(sawCreateCall, 'manager rendered a pimote_create_workspace tool call', 'model chose not to call the tool');
      if (sawCreateCall) {
        assert(await exists(join(agentPathC, 'SOUL.md')), 'Manager created an Agent with SOUL.md');
        const delta = await probeA
          .waitForEvent('workspaces_changed', (e) => (e.changed ?? []).some((row) => row.path === agentPathC && row.nature === 'agent'), 15_000)
          .catch(() => null);
        assert(Boolean(delta), 'workspaces_changed delta broadcasts the new Agent');
        await closeViewedConversation();

        // Find the Agent through the same nature filter.
        assert(await openManagerChat(), 'Manager reopens for the follow-up tool run');
        await sendConversationPrompt(
          `Call the pimote_find_workspaces tool now with nature "agent". After it returns, reply with ONLY the path value of the Agent named "${agentName}", nothing else.`,
        );
        let sawListCall = false;
        let directory = '';
        for (let i = 0; i < 90; i++) {
          await wait(1000);
          const state = await evalBrowser(
            `(() => {
              const assistant = Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ');
              const toolNames = Array.from(document.querySelectorAll('.tool-block .tool-name')).map((e) => e.textContent.trim());
              return { toolCall: toolNames.includes('pimote_find_workspaces'), assistant, tail: document.body.innerText.slice(-400) };
            })()`,
          );
          if (state?.toolCall) {
            sawListCall = true;
          }
          if (state && String(state.assistant ?? '').includes(agentName)) {
            directory = String(state.assistant);
            break;
          }
          if (state && !state.tail.includes('Abort') && i > 30) {
            break;
          }
        }
        soft(sawListCall, 'manager rendered a pimote_find_workspaces tool call', 'model chose not to call the tool');
        assert(directory.includes(agentPathC), `list_workspaces (nature agent) reply carries the Agent canonical path (${directory.slice(0, 80).replaceAll('\n', ' ')})`);
        await closeViewedConversation();
      } else {
        await closeViewedConversation();
      }
    } else {
      console.log('  ⊝ Manager Agent tools skipped — PM_AGENTS_CONFIG not set');
      softFailures.push('Manager Agent tools (PM_AGENTS_CONFIG not set)');
    }

    section('B — hub with a missing member after disk deletion + restart');
    await probeA.send({ type: 'create_hub', name: 'zulu', root: rootA, memberPaths: [join(rootA, 'beta')] });
    await rm(join(rootA, 'beta'), { recursive: true, force: true });
    await stopPimote(child);
    child = startPimote({ port, sandboxHome, agentDir, configPath, logPath });
    await waitForListening(child, port, logPath);
    probeA.close();
    probeB.close();
    probeA = new WsProbe(port, `pm-probe-a2-${randomUUID().slice(0, 8)}`);
    probeB = new WsProbe(port, `pm-probe-b2-${randomUUID().slice(0, 8)}`);
    await probeA.open();
    await probeB.open();
    const reconnectList = await probeA.listWorkspaces();
    assert(
      reconnectList.success === true && reconnectList.data.workspaces.some((f) => f.path === zuluDir),
      'probes reconnect after restart; list_workspaces serves the warm registry',
    );
    await browser(['reload']);
    await browser(['wait', 3500]);
    assert((await rowText(zuluDir)).includes('zulu'), 'a hub remains visible after a member is deleted');

    probeA.close();
    probeB.close();

    section('B — mobile dashboard (manager affordance)');
    await browser(['set', 'viewport', '390', '844']);
    await browser(['reload']);
    await browser(['wait', 2500]);
    assert((await rowText(join(rootA, 'alpha'))).includes('alpha'), 'mobile Home shows primary workspaces directly');
    assert(await evalBrowser(`!document.querySelector('[data-desktop-queue]')`), 'mobile Home has no desktop queue');
    assert(await evalBrowser(`Boolean(document.querySelector('[data-rotation-queue]'))`), 'mobile Home exposes the rotation');
    await browser(['find', 'role', 'button', 'click', '--name', 'Ask Manager', '--exact']);
    await browser(['fill', MANAGER_INPUT, 'Reply with exactly: MOBILE']);
    await browser(['wait', 'button[aria-label="Send"]:enabled']);
    if (agents) {
      await browser(['click', 'button[aria-label="Send"]']);
      await browser(['wait', '#conversation-composer:not(:disabled)']);
      assert(await evalBrowser(`Boolean(document.querySelector('#conversation-composer')?.offsetParent)`), 'mobile manager submission opens the ordinary conversation surface');
      await browser(['screenshot', join(shotsDir, '10-mobile-manager.png')], { allowFailure: true });
      await closeViewedConversation();
    } else {
      soft(false, 'mobile Manager submission', 'PM_AGENTS_CONFIG not set');
    }

    await browser(['close'], { allowFailure: true });
  } catch (error) {
    stats.failures++;
    console.error('[pm-smoke] FAILED:', error);
    try {
      const text = await readFile(logPath, 'utf8');
      console.error('[pm-smoke] server log tail:\n' + text.slice(-8000));
    } catch {
      // Ignore missing log.
    }
    await browser(['close'], { allowFailure: true }).catch(() => {});
  } finally {
    await stopPimote(child).catch(() => {});
    log('server log path:', logPath);
    if (stats.failures === 0 && !process.env.PM_KEEP) {
      await rm(sandboxHome, { recursive: true, force: true }).catch(() => {});
    } else {
      log('sandbox preserved for inspection:', sandboxHome);
    }
  }

  if (softFailures.length) {
    console.log(`\n[pm-smoke] environment-bounded items: ${softFailures.length}`);
    for (const item of softFailures) {
      console.log(`  ⊝ ${item}`);
    }
  }
  console.log(`\n[pm-smoke] complete: ${stats.failures === 0 ? 'PASS' : `${stats.failures} FAIL`}`);
  process.exit(stats.failures === 0 ? 0 : 1);
}

try {
  await main();
} catch (/** @type {unknown} */ error) {
  console.error('[pm-smoke] uncaught:', error);
  process.exit(1);
}
