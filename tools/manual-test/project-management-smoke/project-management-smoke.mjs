#!/usr/bin/env node
// End-to-end smoke for the workspace-management topic (dashboard, hubs, manager).
//
// Boots the real pimote server in an isolated HOME against a fabricated
// multi-root workspace tree (nested entries beneath skipped wrappers, persona
// workspaces, a shortcut-linked external repo, a dirty repo, named branches, a
// fabricated pi session), seeds a local model via PI_CODING_AGENT_DIR for the
// manager LLM, and drives the real PWA with agent-browser plus a second
// WebSocket probe client (two-client `workspaces_changed` sync).
//
// Workspace-UX flows under test: the four-kind creation wizard (repository, persona,
// hub, team — including the detached-worktree hub layout), hub
// member add/remove with representation-aware materialization ("Manage
// members…"), the guarded worktree-hub disband (dirty, observed-session, and
// detached-HEAD reachability rejections, then a successful disband that
// closes the idle observerless hub session itself), and workspace
// archive/restore from the row context menu.
//
// Discovery semantics under test: sparse scan with no depth bound (nested
// entries under SKIPPED wrappers are discovered, never inside included git
// repos), personas via AGENTS.md marker front matter, shortcuts via top-level
// out-of-tree symlinks of included workspaces, and WorkspaceInfo defaults
// (nature/persona/shortcutCount/missing/repos?/userTags?).
//
// Shared boot/probe/browser helpers live in tools/manual-test/lib/.
//
// Optional environment variables:
//   PM_SHOTS=/tmp/dir  keep coherence screenshots outside the disposable sandbox
//   PM_KEEP=1          keep the sandbox even on a passing run

import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { execFile as execFileCb } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve as pathResolve } from 'node:path';
import { promisify } from 'node:util';

const execFile = promisify(execFileCb);

import { makeReporter } from '../lib/report.mjs';
import { freePort, gitInit, writePersona, seedSession, startPimote, stopPimote, waitForListening } from '../lib/sandbox.mjs';
import { WsProbe } from '../lib/ws-probe.mjs';
import { makeBrowserHelpers } from '../lib/browser.mjs';
import { existingSessionDirs } from '../lib/session-dir.mjs';

const REAL_AGENT_DIR = join(process.env.HOME ?? '', '.pi', 'agent');
const BROWSER_SESSION = `project-management-${process.pid}`;

const { assert, soft, section, log, stats, softFailures } = makeReporter('pm-smoke');
const { browser, evalBrowser, fillSelector, wait, revealWorkspace, rowText, rowIcon, starOnRow, rowRenderedNow, openRowMenu, clickMenuItem, clickDialogButton } = makeBrowserHelpers({
  session: BROWSER_SESSION,
  log,
});

// ---------------------------------------------------------------- fixtures

/** A Pimote extension module (default factory) registering the smoke workspace
 *  source through the extension host's `workspaces.registerSource` seam. */
function workspaceSourceModule({ repoDir, hubDir, memberPath, hookLog }) {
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

/** Put the one-box toolbar into manager mode (its composer replaces search). */
async function ensureManagerMode() {
  const ready = await evalBrowser(`Boolean(document.querySelector('textarea[aria-label="Message the manager"]'))`);
  if (ready !== true) {
    await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="Switch to the manager"]'); if (!b) return false; b.click(); return true; })()`);
    await wait(300);
  }
  return (await evalBrowser(`Boolean(document.querySelector('textarea[aria-label="Message the manager"]'))`)) === true;
}

/** Prompt the viewed session through the ordinary conversation composer
 *  (manager sessions are ordinary sessions on the conversation surface). */
async function sendSessionPrompt(text) {
  const filled = await fillSelector('textarea[aria-label="Message"]', text);
  if (filled !== true) {
    return false;
  }
  await evalBrowser(`(() => { const b = document.querySelector('button[title="Send"]'); if (!b) return false; b.click(); return true; })()`);
  return true;
}

/** Close the viewed session — back to the dashboard, session untouched.
 *  Closing the viewed session makes the client adopt the next open profile
 *  session when one exists, so this loops until the close chip clears; every
 *  session here is smoke-owned. Returns whether the session view closed. */
async function closeViewedSession() {
  for (let attempt = 0; attempt < 5; attempt++) {
    const open = await evalBrowser(`Boolean(document.querySelector('button.bg-primary span[title="Close session"]'))`);
    if (open !== true) {
      return true;
    }
    await evalBrowser(`(() => { const b = document.querySelector('button.bg-primary span[title="Close session"]'); if (!b) return false; b.click(); return true; })()`);
    await wait(1000);
  }
  return false;
}

/** Reopen the manager record from the dashboard's "Previous sessions" list. */
async function openManagerHistoryRecord(matcher = 'PONG') {
  await ensureManagerMode();
  await evalBrowser(
    `(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => /Previous sessions/.test(x.textContent ?? '')); if (!b) return 'no-history'; b.click(); return 'clicked'; })()`,
  );
  await wait(1500);
  return await evalBrowser(
    `(() => { const row = Array.from(document.querySelectorAll('button')).find((b) => b.textContent?.includes(${JSON.stringify(matcher)})); if (!row) return 'no-record'; row.click(); return 'clicked'; })()`,
  );
}

// ------------------------------------------------------- flow primitives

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

/** Wait until the viewed session surface mounts: its composer and the
 *  viewed-session close chip — the markers the session assertions pin. The
 *  wizard's own textarea carries no aria-label, so it never matches. The
 *  poll expression must be invoked (`(() => …)()`): an uninvoked arrow
 *  function evaluates to a function object and never sees the DOM. Logs the
 *  mount latency, and on timeout dumps the client state (URL, open dialog,
 *  page head) so a failure names what the browser actually showed. */
async function waitForSessionSurface(timeoutMs = 15_000) {
  const startedAt = Date.now();
  let lastDetail = '';
  const mounted = await waitUntil(async () => {
    const state = await evalBrowser(`(() => ({
        ok: Boolean(document.querySelector('textarea[aria-label="Message"]') && document.querySelector('button.bg-primary span[title="Close session"]')),
        ta: Boolean(document.querySelector('textarea[aria-label="Message"]')),
        chip: Boolean(document.querySelector('button.bg-primary span[title="Close session"]')),
        span: Boolean(document.querySelector('span[title="Close session"]')),
        url: location.pathname,
      }))()`);
    const detail = `ta=${state?.ta} chip=${state?.chip} span=${state?.span} url=${state?.url}`;
    if (detail !== lastDetail) {
      log(`session-surface t=${Date.now() - startedAt}ms ${detail}`);
      lastDetail = detail;
    }
    return state?.ok === true;
  }, timeoutMs);
  if (mounted !== true) {
    const state = await evalBrowser(`(() => ({
      url: location.pathname,
      dialog: Boolean(document.querySelector('[role="dialog"]')),
      dialogText: document.querySelector('[role="dialog"]')?.innerText?.slice(0, 400) ?? null,
      pageHead: document.body.innerText.slice(0, 200),
    }))()`);
    log('session-surface timeout state:', JSON.stringify(state));
  }
  return mounted;
}

/** Open the New session dialog — the creation wizard sits above the picker. */
async function openNewSessionDialog() {
  const opened = await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="New session"]'); if (!b) return false; b.click(); return true; })()`);
  await wait(400);
  return opened === true;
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

/** The wizard text-step title above its textarea ("Vision" | "Persona"). */
async function textStepTitle() {
  return await evalBrowser(`document.querySelector('[role="dialog"] textarea')?.labels?.[0]?.textContent?.trim() ?? ''`);
}

// -------------------------------------------------------------------- main

async function main() {
  console.log('[pm-smoke] workspace-management dashboard/hub/manager smoke');
  const sandboxHome = await mkdtemp(join(tmpdir(), 'project-management-smoke-'));
  const configDir = join(sandboxHome, '.config', 'pimote');
  await mkdir(configDir, { recursive: true });

  // --- Agent dir for the sandbox: real models.json (local jetson provider),
  //     fresh settings.json defaulting to it (no credentials involved).
  const agentDir = join(sandboxHome, 'agent');
  await mkdir(agentDir, { recursive: true });
  const modelsSrc = join(REAL_AGENT_DIR, 'models.json');
  let jetsonUsable;
  try {
    const models = JSON.parse(await readFile(modelsSrc, 'utf8'));
    jetsonUsable = Boolean(models.providers?.jetson);
    if (jetsonUsable) {
      await copyFile(modelsSrc, join(agentDir, 'models.json'));
    }
  } catch {
    jetsonUsable = false;
  }

  // --- Workspace tree (two configured roots + one external dir outside them).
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
  await writePersona(join(rootA, 'omega'), 'Omega', 'Fixture persona without shortcuts');
  await writePersona(join(rootA, 'sigma'), 'Sigma Persona', 'Fixture persona with a shortcut');
  await symlink(join(externalDir, 'charlie'), join(rootA, 'sigma', 'ext')); // top-level out-of-tree symlink → shortcut
  await seedSession(join(agentDir, 'sessions'), join(rootA, 'alpha'), 'What is the launch checklist?', '1. Fuel the rocket. 2. Wake the manager.');

  // --- Workspace-source fixture (SDK workspace vocabulary): a missing repo entry
  //     provisioned by its onWorkspaceOpen hook (under a scan root, so the next
  //     scan flips its missing state), plus a hub entry that pimote would
  //     materialize on open (never opened here).
  const sourceRepoDir = join(rootB, 'source-repo');
  const sourceHubDir = join(externalDir, 'kiwi');
  const hookLog = join(sandboxHome, 'workspace-source-hooks.log');
  const sourcesDir = join(configDir, 'extensions');
  await mkdir(sourcesDir, { recursive: true });
  await writeFile(join(sourcesDir, 'smoke-workspace-source.mjs'), workspaceSourceModule({ repoDir: sourceRepoDir, hubDir: sourceHubDir, memberPath: join(rootB, 'delta'), hookLog }));

  const configPath = join(configDir, 'config.json');
  const config = {
    roots: [rootA, rootB],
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
  log('jetson model =', jetsonUsable ? 'available (manager LLM live)' : 'UNAVAILABLE — manager LLM tests will be environment-bounded');

  let child;
  const westDir = join(rootA, 'west');
  const zuluDir = join(rootA, 'zulu');
  const epsilon = join(rootA, 'epsilon');
  const rhoDir = join(rootA, 'rho');
  const novaDir = join(rootA, 'nova');
  const kappaDir = join(rootA, 'kappa');
  const tauDir = join(rootA, 'tau');
  const vaneDir = join(rootA, 'vane');
  const onyxDir = join(rootA, 'onyx');
  const omegaDir = join(rootA, 'omega');
  const sigmaDir = join(rootA, 'sigma');
  const charlieDir = join(externalDir, 'charlie');
  const deepRepoDir = join(rootA, 'gamma', 'sub', 'deep-repo');

  try {
    child = startPimote({ port, sandboxHome, agentDir, configPath, logPath });
    await waitForListening(child, port, logPath);

    // ============================================================
    section('W — list_workspaces structural probes (sparse scan, personas, shortcuts)');
    // ============================================================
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
    // Personas (marker front matter, no .git).
    const omega = byPath.get(omegaDir);
    const sigma = byPath.get(sigmaDir);
    assert(
      omega?.nature === 'persona' && omega?.persona?.name === 'Omega' && omega?.persona?.description === 'Fixture persona without shortcuts',
      'persona row carries nature + persona metadata',
    );
    assert(omega?.name === 'omega', 'workspace name is the basename, never the persona name');
    assert(sigma?.nature === 'persona' && sigma?.persona?.name === 'Sigma Persona', 'second persona row carries its marker name');
    assert(sigma?.shortcutCount === 1, 'shortcut-bearing persona reports shortcutCount 1 (team variant)');
    assert((byPath.get(join(rootA, 'beta'))?.shortcutCount ?? -1) === 0, 'plain repository reports shortcutCount 0');
    // Shortcut-linked external repo: discovered through sigma's symlink.
    assert(byPath.get(charlieDir)?.nature === 'code', 'external repo reached via shortcut is its own repository row');
    // Source-contributed rows.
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
        (f.nature !== 'code' && f.nature !== 'persona') ||
        typeof f.shortcutCount !== 'number' ||
        f.favorite !== false ||
        f.archived !== false ||
        !Array.isArray(f.tags) ||
        typeof f.missing !== 'boolean' ||
        typeof f.activeSessionCount !== 'number' ||
        typeof f.externalProcessCount !== 'number',
    );
    assert(badDefaults.length === 0, `every WorkspaceInfo row carries required defaults + basename names (${workspaces1.length} rows)`);
    const badPersona = workspaces1.filter((f) => (f.nature === 'persona') !== Boolean(f.persona));
    assert(badPersona.length === 0, 'persona metadata present iff nature === "persona"');
    assert(list1.data.total === workspaces1.length && list1.data.more === false, 'small windows accumulate the complete pinned listing');
    const personaMatches = await probeA.listWorkspaces({ query: 'Sigma Persona' });
    assert(personaMatches.data.total === 1 && personaMatches.data.workspaces[0]?.path === sigmaDir, 'server-authoritative search filters the full pinned order');

    // Own repo facts feed dashboard rows. Complete list_repos remains a picker seam.
    assert(byPath.get(join(rootB, 'delta'))?.repo?.branch === 'feature/zebra', 'plain workspace row carries its own branch facts');
    assert(byPath.get(join(rootA, 'beta'))?.repo?.dirty === true, 'plain workspace row carries its own dirty facts');
    assert(omega?.repo === undefined && sigma?.repo === undefined, 'persona rows omit own repo facts');
    const reposList = await probeA.send({ type: 'list_repos' });
    const repoByPath = new Map((reposList.data?.repos ?? []).map((r) => [r.path, r]));
    assert(repoByPath.get(join(rootB, 'delta'))?.branch === 'feature/zebra', 'delta reports branch feature/zebra (list_repos)');
    assert(repoByPath.get(join(rootA, 'beta'))?.dirty === true, 'beta reports dirty=true (list_repos)');
    assert(repoByPath.get(join(rootA, 'alpha'))?.dirty === false, 'alpha reports dirty=false (list_repos)');
    assert(repoByPath.get(join(rootA, 'alpha'))?.branch === 'main', 'alpha reports branch main (list_repos)');
    assert(repoByPath.has(charlieDir), 'shortcut target repo appears in the repo index (list_repos)');
    assert(!repoByPath.has(omegaDir) && !repoByPath.has(sigmaDir), 'personas are excluded from the repo index');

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
    assert(west.repos.find((r) => r.path === join(rootA, 'beta'))?.dirty === true, 'member repo chip data carries dirty=true for beta');

    // The symlink hub stays; the browser phase observes it live via workspaces_changed
    // (two-client sync in the browser direction).

    // ============================================================
    section('W — create_hub worktree mode (detached checkouts, marker, row facts)');
    // ============================================================
    const alphaWorktree = join(vaneDir, 'alpha');
    const gitIn = (cwd, ...args) => execFile('git', ['-C', cwd, ...args]);
    const createWt = await probeB.send({ type: 'create_hub', name: 'vane', root: rootA, memberPaths: [join(rootA, 'alpha'), omegaDir], memberRepresentation: 'worktree' });
    assert(createWt.success === true && createWt.data?.workspacePath === (await realpath(vaneDir)), 'worktree create_hub returns the canonical hub workspace path');
    assert(
      (await readFile(join(vaneDir, '.pimote-hub.json'), 'utf8').catch(() => '')).trim() === '{"memberRepresentation":"worktree"}',
      'the worktree hub carries the minimal .pimote-hub.json marker',
    );
    assert(
      (await lstat(join(alphaWorktree, '.git')).then(
        (s) => s.isFile(),
        () => false,
      )) === true,
      'the code member materializes as a nested worktree (.git file, not a directory)',
    );
    const { stdout: checkoutRef } = await gitIn(alphaWorktree, 'rev-parse', '--abbrev-ref', 'HEAD');
    const [{ stdout: checkoutSha }, { stdout: sourceSha }] = await Promise.all([gitIn(alphaWorktree, 'rev-parse', 'HEAD'), gitIn(join(rootA, 'alpha'), 'rev-parse', 'HEAD')]);
    assert(checkoutRef.trim() === 'HEAD' && checkoutSha.trim() === sourceSha.trim(), 'the checkout is detached exactly at the source HEAD');
    assert((await readlink(join(vaneDir, 'omega')).catch(() => null)) === omegaDir, 'a persona member in a worktree hub stays a symlink');
    const vaneIgnore = (await readFile(join(vaneDir, '.gitignore'), 'utf8').catch(() => '')).split('\n').filter(Boolean);
    assert(
      vaneIgnore.includes('/.pimote-hub.json') && vaneIgnore.includes('/alpha') && vaneIgnore.includes('/omega'),
      `.gitignore covers the marker and both member names (got: ${JSON.stringify(vaneIgnore)})`,
    );
    const vaneAgents = await readFile(join(vaneDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(vaneAgents.includes('Code members are nested detached Git worktrees; persona members are symlinks'), 'the generated AGENTS.md describes the worktree layout');
    const vaneDelta = await probeA.waitForEvent('workspaces_changed', (e) => e.changed?.some((f) => f.path === vaneDir && f.hub?.representation === 'worktree'));
    assert(Boolean(vaneDelta), 'workspaces_changed carries the worktree hub fact (two-client sync)');
    const list4 = await probeA.listWorkspaces({ repin: true });
    const vane = list4.data.workspaces.find((f) => f.path === vaneDir);
    assert(vane?.hub?.representation === 'worktree' && vane?.members?.length === 2, 'the vane row carries the hub fact and both members');
    const vaneAlpha = vane?.members?.find((m) => m.path === join(rootA, 'alpha'));
    const vaneOmega = vane?.members?.find((m) => m.path === omegaDir);
    assert(
      vaneAlpha?.representation === 'worktree' && vaneAlpha?.worktreePath === alphaWorktree,
      'the worktree member reports its canonical path, representation, and checkout path',
    );
    assert(
      vaneOmega?.representation === 'symlink' && vaneOmega?.worktreePath === undefined && vaneOmega?.nature === 'persona',
      'the persona member reports symlink representation without a checkout path',
    );
    assert(
      vane?.repos?.some((r) => r.path === join(rootA, 'alpha') && r.worktreePath === alphaWorktree),
      'the member repo reports the nested checkout while keeping the canonical source identity (the detached checkout itself has no branch)',
    );
    assert(vane?.shortcutCount === 1, 'shortcutCount counts symlink members only (the persona link)');
    const { stdout: alphaStatusAfterCreate } = await gitIn(join(rootA, 'alpha'), 'status', '--porcelain');
    assert(alphaStatusAfterCreate.trim() === '', 'worktree creation leaves the source checkout clean');

    // ============================================================
    section('W — disband_hub guards (dirty, observed session, unreachable HEAD) and success with idle-session close');
    // ============================================================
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

    // Activity guard, observed side: a session with a live observer rejects.
    // A dedicated probe holds the observation so the main probes stay free.
    const observerProbe = new WsProbe(port, `pm-probe-c-${randomUUID().slice(0, 8)}`);
    await observerProbe.open();
    const busyOpen = await observerProbe.send({ type: 'open_session', workspacePath: vaneDir });
    assert(busyOpen.success === true && Boolean(busyOpen.data?.sessionId), 'a session opens inside the hub for the activity guard');
    const busyDisband = await probeB.send({ type: 'disband_hub', hubPath: vaneDir });
    assert(busyDisband.success === false && String(busyDisband.error ?? '').includes('in use'), 'disband rejects while an observed session lives in the hub subtree');
    assert(await exists(vaneDir), 'the observed-session-rejected hub stays on disk');
    // The observer leaves: the slot stays open but idle and observerless.
    observerProbe.close();

    // Reachability guard: a detached HEAD no branch ref reaches. The idle
    // observerless session from the last step is still live here — this
    // disband attempt proves the guard closed it, because the activity check
    // passed and the rejection names the checkout, not the session.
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
    // The final disband also closes the idle hub session left open above.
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

    // ============================================================
    section('W — add_hub_member / remove_hub_member + create_persona_workspace');
    // ============================================================
    // Wire probes for the membership and persona commands: success paths,
    // duplicate-name rejection, and workspaces_changed deltas carrying members.
    const personaMark = Date.now();
    const personaResp = await probeB.send({
      type: 'create_persona_workspace',
      root: rootA,
      name: 'rho',
      description: 'Wire-probed persona',
      personaText: 'You are Rho, a wire-probed persona.',
    });
    assert(personaResp.success === true && personaResp.data?.workspacePath === rhoDir, 'create_persona_workspace returns the created workspace path');
    const rhoAgents = await readFile(join(rhoDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(
      rhoAgents.startsWith('---\nkind: persona\n') && rhoAgents.includes('name: "rho"') && rhoAgents.includes('description: "Wire-probed persona"'),
      'persona AGENTS.md carries marker front matter (kind, name, description)',
    );
    assert(rhoAgents.includes('You are Rho, a wire-probed persona.'), 'persona text lands as the AGENTS.md body');
    assert((await readFile(join(rhoDir, 'memory.md'), 'utf8').catch(() => '')).length > 0, 'persona carries a memory.md stub');
    assert(
      await waitUntil(async () =>
        probeA.eventsSince(personaMark, 'workspaces_changed').some((entry) => (entry.event.changed ?? []).some((row) => row.path === rhoDir && row.nature === 'persona')),
      ),
      'workspaces_changed broadcasts the new persona row',
    );

    const addMark = Date.now();
    const addResp = await probeB.send({ type: 'add_hub_member', hubPath: westDir, memberPath: rhoDir });
    assert(addResp.success === true, 'add_hub_member accepts a discovered persona');
    assert((await readlink(join(westDir, 'rho')).catch(() => null)) === rhoDir, 'add_hub_member links the member into the hub workspace');
    const westAfterAdd = await readFile(join(westDir, 'AGENTS.md'), 'utf8');
    assert(westAfterAdd.includes('- rho (persona): always spin a sub-agent in this workspace to interact with it.'), 'hub AGENTS.md gains the exact seeded persona line');
    assert(
      await waitUntil(async () =>
        probeA
          .eventsSince(addMark, 'workspaces_changed')
          .some((entry) =>
            (entry.event.changed ?? []).some((row) => row.path === westDir && (row.members ?? []).some((m) => m.path === rhoDir && m.name === 'rho' && m.nature === 'persona')),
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
    assert(!(await readFile(join(westDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- rho (persona)'), 'remove_hub_member drops the seeded line');
    assert(
      (await stat(join(rhoDir, 'AGENTS.md')).then(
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

    // ============================================================
    section('W — unscanned-cwd session fallback (classifyWorkspace)');
    // ============================================================
    // Sessions may live in cwds outside the scan roots (voice, takeover,
    // session-replacement flows): list/open must work there and serve a
    // synthetic workspace row classified on the fly — without listing or
    // curating the cwd merely because a session was opened in it.
    const strayCode = join(sandboxHome, 'stray-code'); // no git, no marker
    const strayPersona = join(sandboxHome, 'stray-persona'); // marker front matter
    await mkdir(strayCode, { recursive: true });
    await writePersona(strayPersona, 'Stray Persona', 'Persona outside the scan roots');
    await seedSession(join(agentDir, 'sessions'), strayCode, 'Session in an unscanned cwd', 'Answer from the fallback.');

    const straySessions = await probeA.send({ type: 'list_sessions', workspacePath: strayCode });
    assert(
      straySessions.success === true && straySessions.data.sessions.some((s) => s.firstMessage === 'Session in an unscanned cwd'),
      'list_sessions lists sessions in an unscanned cwd',
    );

    const codeOpen = await probeA.send({ type: 'open_session', workspacePath: strayCode });
    assert(codeOpen.success === true && Boolean(codeOpen.data?.sessionId), 'open_session succeeds in an unscanned plain cwd');
    // The acting connection applies its own open locally: classification
    // arrives in the command response's `workspace` (session_opened goes to
    // other clients only).
    const codeWorkspace = codeOpen.data?.workspace;
    assert(
      codeWorkspace?.path === strayCode && codeWorkspace?.name === 'stray-code' && codeWorkspace?.nature === 'code' && codeWorkspace?.persona === undefined && codeWorkspace?.shortcutCount === 0,
      'fallback workspace row: basename name, code nature (no marker, no git), shortcutCount 0',
    );
    assert(
      codeWorkspace?.favorite === false && codeWorkspace?.archived === false && codeWorkspace?.missing === false && Array.isArray(codeWorkspace?.tags) && codeWorkspace?.tags.length === 0,
      'fallback workspace row carries plain defaults (favorite/archived/missing false, tags empty)',
    );

    const personaOpen = await probeA.send({ type: 'open_session', workspacePath: strayPersona });
    assert(personaOpen.success === true && Boolean(personaOpen.data?.sessionId), 'open_session succeeds in an unscanned persona-marker cwd');
    const personaWorkspace = personaOpen.data?.workspace;
    assert(
      personaWorkspace?.nature === 'persona' &&
        personaWorkspace?.name === 'stray-persona' &&
        personaWorkspace?.persona?.name === 'Stray Persona' &&
        personaWorkspace?.persona?.description === 'Persona outside the scan roots',
      'fallback classifies the marker cwd as persona with its front-matter metadata',
    );

    const afterFallback = await probeA.listWorkspaces({ repin: true });
    assert(!afterFallback.data.workspaces.some((f) => f.path === strayCode || f.path === strayPersona), 'unscanned cwds are never listed merely because a session was opened there');
    // Close the fallback sessions: an open profile session makes the
    // browser's next viewed-session close adopt it instead of returning to
    // the dashboard (the shared per-user open-session set).
    await probeA.send({ type: 'close_session', sessionId: codeOpen.data?.sessionId });
    await probeA.send({ type: 'close_session', sessionId: personaOpen.data?.sessionId });

    // ============================================================
    section('W — legacy registry read-compat (multiRepo → hubs)');
    // ============================================================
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

    // ============================================================
    section('B — dashboard render (desktop): icons, personas, sparse scan');
    // ============================================================
    await browser(['close'], { allowFailure: true });
    await browser(['set', 'viewport', '1280', '900']);
    await browser(['open', `http://127.0.0.1:${port}/`]);
    await browser(['wait', 3000]);
    const snap = (await browser(['snapshot', '-i'])).stdout;
    assert(snap.includes('New session'), 'dashboard exposes the New session button');
    const pageText = String(await evalBrowser('document.body.innerText'));
    for (const workspace of legacyList.data.workspaces) {
      const name = workspace.persona?.name ?? workspace.name;
      assert((await rowText(workspace.path)).includes(name), `dashboard lists workspace ${name} after virtualized scrolling`);
    }
    assert(!pageText.includes('gamma'), 'skipped wrapper gamma absent from the dashboard');
    // Four workspace kinds by nature and hub membership.
    assert((await rowIcon(join(rootA, 'beta'))) === 'repository', 'beta renders the repository icon');
    assert((await rowIcon(westDir)) === 'hub', 'west renders the hub icon');
    assert((await rowIcon(omegaDir)) === 'persona', 'omega renders the persona icon');
    assert((await rowIcon(sigmaDir)) === 'team', 'sigma renders the team icon');
    // Persona rows lead with the persona display name + description subtitle.
    const omegaText = await rowText(omegaDir);
    assert(omegaText.includes('Omega') && omegaText.includes('Fixture persona without shortcuts'), 'persona row shows the persona name and description subtitle');
    const sigmaText = await rowText(sigmaDir);
    assert(sigmaText.includes('Sigma Persona') && !sigmaText.includes('sigma'), 'persona row never shows the workspace basename as its name');
    // Hub creation lives in the New-session wizard's four-kind row; the
    // toolbar overflow menu keeps curation actions only.
    await browser(['click', 'button[title="More workspace actions"]']);
    await browser(['wait', 400]);
    const toolbarMenuSnap = (await browser(['snapshot', '-i'])).stdout;
    assert(toolbarMenuSnap.includes('Show archived'), 'toolbar keeps the curation menu (Show archived)');
    assert(!toolbarMenuSnap.includes('Create hub'), 'the toolbar menu no longer hosts hub creation (wizard-only)');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);
    const managerAffordance = await evalBrowser(`Boolean(document.querySelector('button[aria-label="Switch to the manager"]'))`);
    assert(managerAffordance === true, 'manager affordance is in the home toolbar');

    // west was created by client B before this browser loaded, so it is
    // part of the connection's initial pinned order.
    const westText = await rowText(westDir);
    assert(westText.includes('alpha') && westText.includes('beta'), 'hub member chips render on the west row');

    // Live broadcast INTO the browser: client A (probe) favorites a workspace;
    // the dashboard re-renders without a reload.
    await probeA.send({ type: 'update_workspace', workspacePath: join(rootA, 'gamma', 'lib'), favorite: true });
    await revealWorkspace(join(rootA, 'gamma', 'lib'));
    assert(await waitUntil(() => starOnRow(join(rootA, 'gamma', 'lib'))), 'favorite made by client A appears live in the browser (workspaces_changed re-render)');

    await browser(['screenshot', join(shotsDir, '01-dashboard.png')], { allowFailure: true });

    // ============================================================
    section('B — new-session dialog search (workspaces + persona display names)');
    // ============================================================
    await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="New session"]'); if (!b) return false; b.click(); return true; })()`);
    await browser(['wait', 400]);
    await fillSelector('[role="dialog"] input[placeholder="Search workspaces"]', 'alp');
    await browser(['wait', 300]);
    const searchText = String(await evalBrowser('document.body.innerText'));
    assert(searchText.includes('alpha'), 'search keeps matching workspace alpha');
    assert(!/\bdelta\b/.test(searchText.split('Start a new session')[1] ?? ''), 'search filters non-matching workspaces in the picker');
    await fillSelector('[role="dialog"] input[placeholder="Search workspaces"]', 'Sigma Persona');
    await browser(['wait', 300]);
    const personaSearch = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(personaSearch.includes('Sigma Persona') && !personaSearch.includes('delta'), 'picker search matches persona display names and filters the rest');
    await browser(['screenshot', join(shotsDir, '02-search.png')], { allowFailure: true });
    await browser(['find', 'role', 'button', 'click', '--name', 'Cancel']);
    await browser(['wait', 300]);

    // ============================================================
    section('B — new session from a workspace (journey 1) + warm cache');
    // ============================================================
    await revealWorkspace(join(rootA, 'alpha'));
    const newSessionOk = await evalBrowser(`(() => { const b = document.querySelector('button[title="New session in alpha"]'); if (!b) return false; b.click(); return true; })()`);
    assert(newSessionOk === true, 'per-workspace new-session button clickable');
    // The session composer replaces the manager pane; placeholders are not in
    // innerText, so assert on elements: a non-manager textarea and the workspace instructions action.
    let composerSeen = false;
    for (let i = 0; i < 30; i++) {
      await wait(500);
      const state = await evalBrowser(
        `(() => ({ composer: Boolean(document.querySelector('textarea:not([aria-label="Message the manager"])')), status: Boolean(document.querySelector('[aria-label="Edit workspace AGENTS.md"]')) }))()`,
      );
      if (state?.composer) {
        composerSeen = true;
        assert(state.status === true, 'session StatusBar visible');
        break;
      }
    }
    assert(composerSeen, 'session view mounted (composer visible)');
    // Green active dot on alpha's row once back on the dashboard.
    const closeOk = await evalBrowser(
      `(() => { const x = document.querySelector('button.bg-primary span[title="Close session"]'); if (!x) return false; x.click(); return true; })()`,
    );
    assert(closeOk === true, 'viewed-session chip exposes Close session');
    await browser(['wait', 1500]);
    const dashText = String(await evalBrowser('document.body.innerText'));
    assert(dashText.includes('New session'), 'closing the session returns to the dashboard');
    assert((await rowText(join(rootA, 'beta'))).includes('beta'), 'warm cache: workspace list survives session navigation without a reload');
    // Live-session indicator across clients: the probe opens a session in
    // beta; the dashboard (still open in the browser) lights beta's dot.
    const betaOpen = await probeA.send({ type: 'open_session', workspacePath: join(rootA, 'beta') });
    await revealWorkspace(join(rootA, 'beta'));
    let betaDot = false;
    for (let i = 0; i < 20; i++) {
      await wait(500);
      betaDot = await evalBrowser(
        `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(join(rootA, 'beta'))} + '"]'); return Boolean(s?.closest('.group')?.querySelector('.bg-status-connected')); })()`,
      );
      if (betaDot === true) {
        break;
      }
    }
    assert(betaDot === true, 'beta row shows the active-session dot for a session opened by another client');
    // Close the probe's beta session now: an open profile session would make
    // the browser's next viewed-session close adopt it instead of returning
    // to the dashboard (the shared per-user open-session set).
    await probeA.send({ type: 'close_session', sessionId: betaOpen.data?.sessionId });

    // ============================================================
    section('B — resume fabricated session (journey 1/2 settled half)');
    // ============================================================
    // One row tap expands the workspace to its full session history.
    await revealWorkspace(join(rootA, 'alpha'));
    await evalBrowser(
      `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(join(rootA, 'alpha'))} + '"]'); if (!s) return false; s.closest('button').click(); return true; })()`,
    );
    await browser(['wait', 600]);
    const resumeOk = await evalBrowser(
      `(() => { const rows = Array.from(document.querySelectorAll('button')).filter(b => (b.textContent ?? '').includes('launch checklist')); if (!rows.length) return 'no-row'; rows[0].click(); return 'clicked'; })()`,
    );
    log('resume row:', resumeOk);
    assert(resumeOk === 'clicked', 'session history row for the fabricated session is listed');
    await browser(['wait', 3000]);
    const resumeText = String(await evalBrowser('document.body.innerText'));
    assert(resumeText.includes('What is the launch checklist?'), 'resume renders the fabricated user message');
    assert(resumeText.includes('Fuel the rocket'), 'resume renders the fabricated assistant message');
    await browser(['screenshot', join(shotsDir, '03-resume.png')], { allowFailure: true });
    await evalBrowser(`document.querySelector('button.bg-primary span[title="Close session"]')?.click()`);
    await browser(['wait', 1500]);

    // ============================================================
    section('B — favorite + reload persistence (reconnect refetch)');
    // ============================================================
    await revealWorkspace(join(rootA, 'alpha'));
    const favBefore = await evalBrowser(`Boolean(document.querySelector('button[aria-label="Favorite alpha"]'))`);
    const favClick = await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="Favorite alpha"]'); if (!b) return false; b.click(); return true; })()`);
    assert(favClick === true, 'alpha star button clickable');
    await browser(['wait', 800]);
    await revealWorkspace(join(rootA, 'alpha'));
    const favAfter = await evalBrowser(`Boolean(document.querySelector('button[aria-label="Unfavorite alpha"]'))`);
    assert(favBefore === true && favAfter === true, 'alpha star toggled to favorite without relying on virtualized DOM counts');
    await browser(['reload']);
    await browser(['wait', 2500]);
    assert(await starOnRow(join(rootA, 'alpha')), 'favorite survives reload');
    // Favorites-first ordering (manual ordering is retired).
    const favoriteOrder = await evalBrowser(`(() => {
      const rows = Array.from(document.querySelectorAll('[data-workspace-path]'));
      const flags = rows.map((s) => Boolean(s.closest('.group')?.querySelector('button[title="Unfavorite"]')));
      const lastFav = flags.lastIndexOf(true);
      const firstPlain = flags.indexOf(false);
      return firstPlain === -1 || lastFav < firstPlain;
    })()`);
    assert(favoriteOrder === true, 'favorite rows sort above non-favorite rows');

    // ============================================================
    section('B — tags (add, search, persist, remove)');
    // ============================================================
    await revealWorkspace(join(rootA, 'alpha'));
    await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="Add tag to alpha"]'); if (!b) return false; b.click(); return true; })()`);
    await browser(['wait', 400]);
    await fillSelector('[role="dialog"] input[placeholder="Tag name"]', 'client-work');
    await clickDialogButton('Add tag');
    await browser(['wait', 800]);
    assert((await rowText(join(rootA, 'alpha'))).includes('client-work'), 'tag chip renders on the workspace row');
    // Search over tags surfaces the workspace (toolbar search box).
    await fillSelector('input[aria-label="Search workspaces"]', 'client-work');
    await browser(['wait', 400]);
    const tagSearch = String(await evalBrowser('document.body.innerText'));
    assert(tagSearch.includes('alpha'), 'tag search surfaces the tagged workspace');
    await fillSelector('input[aria-label="Search workspaces"]', '');
    await browser(['wait', 300]);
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

    // ============================================================
    section('B — archive / show-archived');
    // ============================================================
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

    // ============================================================
    section('B — create workspace wizard: repository flow (mkdir + git init + AGENTS.md stub)');
    // ============================================================
    assert((await openNewSessionDialog()) === true, 'New session dialog opens with the creation wizard');
    assert((await clickWizardKind('repository')) === true, 'wizard kind row exposes the repository kind button');
    assert(await pickWizardRoot(rootA), 'wizard lists the configured roots; root A picked');
    assert((await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'epsilon')) === true, 'identity step accepts the workspace name');
    assert((await clickDialogButton('Next')) === true, 'identity step advances with Next');
    assert((await textStepTitle()) === 'Vision', 'repository text step is titled Vision');
    assert((await clickDialogButton('Create')) === true, 'skippable text step: Create without a vision body');
    assert((await waitForSessionSurface()) === true, 'repository flow opens the new session');
    await closeViewedSession();
    assert((await rowText(epsilon)).includes('epsilon'), 'created workspace appears in the dashboard');
    const epsilonGit = await stat(join(epsilon, '.git')).then(
      () => true,
      () => false,
    );
    assert(epsilonGit, 'epsilon/.git exists on disk (mkdir + git init)');
    const epsilonAgents = await readFile(join(epsilon, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(epsilonAgents.startsWith('# epsilon\n'), 'epsilon/AGENTS.md exists with its seeded heading stub');

    // ============================================================
    section('B — create workspace wizard: persona flow (marker + memory.md)');
    // ============================================================
    assert((await openNewSessionDialog()) === true, 'New session dialog opens for the persona flow');
    assert((await clickWizardKind('persona')) === true, 'wizard kind row exposes the persona kind button');
    await pickWizardRoot(rootA);
    await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'nova');
    assert(
      (await fillSelector('[role="dialog"] input[placeholder="Description (optional)"]', 'Wizard-seeded persona')) === true,
      'persona identity step accepts an optional description',
    );
    assert((await clickDialogButton('Next')) === true, 'persona identity step advances with Next');
    assert((await textStepTitle()) === 'Persona', 'persona kinds title the text step Persona');
    await fillSelector('[role="dialog"] textarea', 'You are Nova, the wizard-seeded guide.');
    assert((await clickDialogButton('Create')) === true, 'persona flow creates from the Persona text step');
    assert((await waitForSessionSurface()) === true, 'persona flow opens the new session');
    await closeViewedSession();
    const novaAgents = await readFile(join(novaDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(
      novaAgents.startsWith('---\nkind: persona\n') && novaAgents.includes('name: "nova"') && novaAgents.includes('description: "Wizard-seeded persona"'),
      'persona AGENTS.md carries marker front matter (kind, name, description)',
    );
    assert(novaAgents.includes('You are Nova, the wizard-seeded guide.'), 'persona text lands as the AGENTS.md body');
    assert((await readFile(join(novaDir, 'memory.md'), 'utf8').catch(() => '')).length > 0, 'persona flow seeds memory.md');

    // ============================================================
    section('B — create workspace wizard: hub flow (symlinks + managed block)');
    // ============================================================
    assert((await openNewSessionDialog()) === true, 'New session dialog opens for the hub flow');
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
    assert((await waitForSessionSurface()) === true, 'hub flow opens the new session');
    await closeViewedSession();
    assert((await readlink(join(kappaDir, 'alpha')).catch(() => null)) === join(rootA, 'alpha'), 'hub symlink points at alpha');
    assert((await readlink(join(kappaDir, 'delta')).catch(() => null)) === join(rootB, 'delta'), 'hub symlink points at delta');
    const kappaAgents = await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(kappaAgents.includes('Shared hub for the kappa workstream.'), 'Vision text lands as the hub AGENTS.md body');
    assert(kappaAgents.includes('<!-- pimote:members (managed block) -->') && kappaAgents.includes('<!-- /pimote:members -->'), 'hub AGENTS.md carries the managed block markers');
    assert(
      kappaAgents.includes('- alpha (code): read nested AGENTS.md for context.') && kappaAgents.includes('- delta (code): read nested AGENTS.md for context.'),
      'managed block seeds the exact code link lines',
    );

    // ============================================================
    section('B — create workspace wizard: team flow (marker + symlinks + managed block + memory.md)');
    // ============================================================
    assert((await openNewSessionDialog()) === true, 'New session dialog opens for the team flow');
    assert((await clickWizardKind('team')) === true, 'wizard kind row exposes the team kind button');
    await pickWizardRoot(rootA);
    await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'tau');
    await fillSelector('[role="dialog"] input[placeholder="Description (optional)"]', 'Wizard-seeded team');
    assert((await clickDialogButton('Next')) === true, 'team identity advances to the member step');
    assert((await clickDialogWorkspaceRow(omegaDir)) === 1, 'member picker offers the persona omega');
    assert((await clickDialogWorkspaceRow(join(rootA, 'alpha'))) === 1, 'member picker offers the repository alpha');
    assert((await clickDialogButton('Next')) === true, 'team member step advances with the chosen members');
    await fillSelector('[role="dialog"] textarea', 'You are Tau, the team coordinator.');
    assert((await textStepTitle()) === 'Persona', 'team text step is titled Persona');
    assert((await clickDialogButton('Create')) === true, 'team flow creates from the Persona text step');
    assert((await waitForSessionSurface()) === true, 'team flow opens the new session');
    await closeViewedSession();
    assert((await readlink(join(tauDir, 'omega')).catch(() => null)) === omegaDir, 'team symlink points at the persona member');
    assert((await readlink(join(tauDir, 'alpha')).catch(() => null)) === join(rootA, 'alpha'), 'team symlink points at the code member');
    const tauAgents = await readFile(join(tauDir, 'AGENTS.md'), 'utf8').catch(() => '');
    assert(
      tauAgents.startsWith('---\nkind: persona\n') && tauAgents.includes('name: "tau"') && tauAgents.includes('description: "Wizard-seeded team"'),
      'team AGENTS.md carries persona-marker front matter',
    );
    assert(tauAgents.includes('You are Tau, the team coordinator.'), 'persona text lands as the team AGENTS.md body');
    assert(
      tauAgents.includes('- omega (persona): always spin a sub-agent in this workspace to interact with it.') &&
        tauAgents.includes('- alpha (code): read nested AGENTS.md for context.'),
      'managed block seeds the nature-worded link lines',
    );
    assert((await readFile(join(tauDir, 'memory.md'), 'utf8').catch(() => '')).length > 0, 'team seeds memory.md');

    // ============================================================
    section('B — Manage members… (add/remove: symlink + seeded line + member survives)');
    // ============================================================
    assert((await openRowMenu(kappaDir)) === true, 'row context menu opens on the kappa hub row');
    assert((await clickMenuItem('Manage members…')) === true, 'hub row menu exposes Manage members…');
    await browser(['wait', 400]);
    const membersDialogText = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(membersDialogText.includes('a hub is a workspace composed of shortcuts to its members'), 'members dialog carries the one comprehension header line');
    assert(
      (await evalBrowser(`Boolean(document.querySelector('[role="dialog"] button[aria-label="Remove alpha"]'))`)) === true,
      'members dialog lists current members with remove buttons',
    );
    assert((await clickDialogWorkspaceRow(omegaDir)) === 1, 'add picker offers the discovered persona omega');
    assert(
      await waitUntil(
        async () =>
          (await readlink(join(kappaDir, 'omega')).catch(() => null)) === omegaDir &&
          (await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- omega (persona): always spin a sub-agent in this workspace to interact with it.'),
      ),
      'add seeds the hub symlink and the exact persona link line',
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
          !(await readFile(join(kappaDir, 'AGENTS.md'), 'utf8').catch(() => '')).includes('- omega (persona):'),
      ),
      'remove drops the hub symlink and the seeded line',
    );
    const omegaSurvives = await stat(join(omegaDir, 'AGENTS.md')).then(
      () => true,
      () => false,
    );
    assert(omegaSurvives, 'member workspace survives removal');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    // ============================================================
    section('B — wizard: detached-worktree hub flow (representation choice)');
    // ============================================================
    assert((await openNewSessionDialog()) === true, 'New session dialog opens for the detached-worktree hub flow');
    assert((await clickWizardKind('hub')) === true, 'wizard kind row exposes the hub kind button');
    await pickWizardRoot(rootA);
    await fillSelector('[role="dialog"] input[placeholder="Workspace name"]', 'onyx');
    assert((await clickDialogButton('Next')) === true, 'identity advances to the member step');
    assert((await clickDialogWorkspaceRow(join(rootA, 'alpha'))) === 1, 'member picker offers alpha');
    assert((await clickDialogWorkspaceRow(omegaDir)) === 1, 'member picker offers the persona omega');
    const defaultNote = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(defaultNote.includes('Code members stay at their canonical workspaces'), 'the member step defaults to the symlink layout');
    const worktreeChoice = await evalBrowser(
      `(() => { const b = Array.from(document.querySelectorAll('[role="dialog"] button')).find((x) => x.textContent?.trim() === 'Detached worktrees'); if (!b) return false; b.click(); return true; })()`,
    );
    assert(worktreeChoice === true, 'the member step offers the Detached worktrees choice');
    const worktreeNote = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(
      worktreeNote.includes('will use nested detached worktrees') && worktreeNote.includes('Persona members remain symlinked'),
      'the helper text explains the worktree layout and persona symlinks',
    );
    assert((await clickDialogButton('Next')) === true, 'member step advances with the chosen members');
    await fillSelector('[role="dialog"] textarea', 'Detached hub for the onyx workstream.');
    assert((await clickDialogButton('Create')) === true, 'worktree hub flow creates from the Vision text step');
    assert((await waitForSessionSurface()) === true, 'worktree hub flow opens the new session');
    // The viewed-session close chip detaches (per-user unlink) and leaves the
    // server runtime running, so the probe ends the slot with close_session
    // before the guarded disband journey.
    const onyxSessionId = await evalBrowser(`location.pathname.startsWith('/sessions/') ? location.pathname.split('/')[2] : null`);
    assert((await closeViewedSession()) === true, 'closing the worktree-hub session returns to the dashboard');
    await probeA.send({ type: 'close_session', sessionId: onyxSessionId });
    assert(
      (await readFile(join(onyxDir, '.pimote-hub.json'), 'utf8').catch(() => '')).trim() === '{"memberRepresentation":"worktree"}',
      'the wizard-created hub carries the worktree marker',
    );
    assert(
      (await lstat(join(onyxDir, 'alpha', '.git')).then(
        (s) => s.isFile(),
        () => false,
      )) === true,
      'wizard creation detached the code member (worktree .git file)',
    );
    assert((await readlink(join(onyxDir, 'omega')).catch(() => null)) === omegaDir, 'wizard creation symlinked the persona member');
    assert((await rowText(onyxDir)).includes('onyx'), 'the worktree hub row renders on the dashboard');

    // ============================================================
    section('B — worktree hub members dialog (representations + edits)');
    // ============================================================
    assert((await openRowMenu(onyxDir)) === true, 'row context menu opens on the worktree hub row');
    assert((await clickMenuItem('Manage members…')) === true, 'worktree hub row menu exposes Manage members…');
    await browser(['wait', 400]);
    const wtDialogText = String(await evalBrowser(`(() => { const d = document.querySelector('[role="dialog"]'); return d ? d.innerText : ''; })()`));
    assert(wtDialogText.includes('Code members use detached worktrees here; persona members use symlinks'), 'the members dialog intro describes the worktree layout');
    assert(wtDialogText.includes('· detached worktree'), 'the worktree member line reports its representation');
    assert(wtDialogText.includes(join(onyxDir, 'alpha')), 'the worktree member line shows the nested checkout path');
    assert(wtDialogText.includes('· symlink'), 'the persona member line reports symlink representation');
    assert(wtDialogText.includes('Code members join as detached worktrees.'), 'the add picker states the layout new code members get');
    // Representation-aware edit: a code member detaches, a persona symlinks.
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
    assert((await clickDialogWorkspaceRow(rhoDir)) === 1, 'add picker offers the persona rho');
    assert(await waitUntil(async () => (await readlink(join(onyxDir, 'rho')).catch(() => null)) === rhoDir), 'adding a persona member to a worktree hub still symlinks it');
    await browser(['press', 'Escape']);
    await browser(['wait', 300]);

    // ============================================================
    section('B — guarded worktree disband from the dashboard (UI)');
    // ============================================================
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
      await waitUntil(async () => ((await probeA.listWorkspaces({ repin: true })).data.workspaces.find((f) => f.path === onyxDir)?.activeSessionCount ?? 1) === 0, 10_000),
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

    // Activity guard through the dialog: a live session in the hub blocks.
    const onyxOpen = await probeA.send({ type: 'open_session', workspacePath: onyxDir });
    assert(onyxOpen.success === true && Boolean(onyxOpen.data?.sessionId), 'a session opens in the hub for the activity-guard journey');
    assert((await openRowMenu(onyxDir)) === true, 'the row menu reopens for the activity-guard attempt');
    assert((await clickMenuItem('Disband worktree hub…')) === true, 'the disband item reopens the dialog');
    await browser(['wait', 400]);
    assert((await clickDialogButton('Disband')) === true, 'the disband attempt reaches the server');
    const busyAlert = await waitUntil(
      async () => String(await evalBrowser(`(() => { const a = document.querySelector('[role="dialog"] p[role="alert"]'); return a ? a.textContent : ''; })()`)).includes('in use'),
      8000,
    );
    assert(busyAlert, 'a live hub session blocks disband with the in-use error');
    await probeA.send({ type: 'close_session', sessionId: onyxOpen.data.sessionId });
    assert(
      await waitUntil(async () => ((await probeA.listWorkspaces({ repin: true })).data.workspaces.find((f) => f.path === onyxDir)?.activeSessionCount ?? 1) === 0, 10_000),
      'the hub session released before the retry',
    );
    // The dialog stayed open; the same Disband button retries and succeeds
    // once the hub session closed.
    assert((await clickDialogButton('Disband')) === true, 'retrying disband after the hub session closed');
    const rowGone = await waitUntil(async () => !(await probeA.listWorkspaces({ repin: true })).data.workspaces.some((f) => f.path === onyxDir), 10_000);
    assert(rowGone, 'the disbanded hub row leaves the workspace listing');
    assert(!(await exists(onyxDir)), 'the hub directory is gone after the UI disband');
    assert(await exists(omegaDir), 'disband never follows member symlinks (the persona survives)');
    const { stdout: onyxAlphaStatus } = await execFile('git', ['-C', join(rootA, 'alpha'), 'status', '--porcelain']);
    const { stdout: onyxAlphaBranch } = await execFile('git', ['-C', join(rootA, 'alpha'), 'rev-parse', '--abbrev-ref', 'HEAD']);
    const { stdout: onyxAlphaWorktrees } = await execFile('git', ['-C', join(rootA, 'alpha'), 'worktree', 'list', '--porcelain']);
    assert(
      onyxAlphaStatus.trim() === '' && onyxAlphaBranch.trim() === 'main' && !onyxAlphaWorktrees.includes(onyxDir),
      'the guarded disband leaves the canonical source on main, clean, with no stale worktree registration',
    );

    // ============================================================
    section('B — Archive workspace / Restore workspace (workspace curation only)');
    // ============================================================
    // Exercise on alpha: its fabricated session record is a real persisted
    // record (wizard-opened sessions stay empty and write no jsonl).
    const alphaDir = join(rootA, 'alpha');
    const sessionsBefore = await probeA.send({ type: 'list_sessions', workspacePath: alphaDir });
    const sessionIdsBefore = (sessionsBefore.data?.sessions ?? []).map((s) => s.id).sort();
    assert(sessionIdsBefore.length > 0 && (sessionsBefore.data?.sessions ?? []).every((s) => s.archived !== true), 'alpha session records start present and unarchived');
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
    const sessionsAfter = await probeA.send({ type: 'list_sessions', workspacePath: alphaDir });
    const sessionIdsAfter = (sessionsAfter.data?.sessions ?? []).map((s) => s.id).sort();
    assert(
      JSON.stringify(sessionIdsAfter) === JSON.stringify(sessionIdsBefore) && (sessionsAfter.data?.sessions ?? []).every((s) => s.archived !== true),
      'workspace archive/restore leaves session records unarchived and unchanged',
    );

    // ============================================================
    section('B — hub member chips carry nested repo state (dirty dot)');
    // ============================================================
    // Hub creation UI coverage lives in the wizard flows (kappa symlinks,
    // onyx detached worktrees). Here: the member chip's repo facts.
    await revealWorkspace(westDir);
    const westDirty = await evalBrowser(
      `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(westDir)} + '"]'); const row = s?.closest('.group'); const chip = Array.from(row?.querySelectorAll('span[title]') ?? []).find(x => (x.getAttribute('title') ?? '').includes('beta')); return chip?.querySelector('span[title="Uncommitted changes"]') ? 'dirty-dot' : 'no-dirty-dot'; })()`,
    );
    assert(westDirty === 'dirty-dot', 'beta chip in west shows the dirty dot');
    await browser(['screenshot', join(shotsDir, '05-hub-chips.png')], { allowFailure: true });

    // ============================================================
    section('B — source hooks: missing source repo provisions on open');
    // ============================================================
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
    await evalBrowser(`document.querySelector('button.bg-primary span[title="Close session"]')?.click()`);
    await browser(['wait', 1500]);

    // ============================================================
    section('B — manager chat: streamed response (live LLM)');
    // ============================================================
    if (jetsonUsable) {
      const managerMode = await ensureManagerMode();
      assert(managerMode, 'manager composer reachable from the home toolbar');
      // Manager mode lives in the one-box toolbar; its panel form is retired
      // (741e2a3). The near-zero-height 'Previous sessions' strip offers the
      // persisted manager sessions.
      const historyStrip = await evalBrowser(`(() => Array.from(document.querySelectorAll('button')).some((b) => /Previous sessions/.test(b.textContent ?? '')))()`);
      assert(historyStrip === true, 'manager mode exposes the Previous sessions strip');
      const filled = await fillSelector('textarea[aria-label="Message the manager"]', 'Reply with exactly: PONG');
      assert(filled, 'manager composer accepts text');
      await evalBrowser(`(() => { const b = document.querySelector('button[title="Send"]'); if (!b) return false; b.click(); return true; })()`);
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
      // Submission is ordinary conversation navigation: the manager session
      // opens on the conversation surface, not in a dashboard transcript pane.
      const conversationOpen = await evalBrowser(
        `(() => Boolean(document.querySelector('textarea[aria-label="Message"]') && document.querySelector('button.bg-primary span[title="Close session"]')))()`,
      );
      assert(conversationOpen === true, 'submission opens the manager session on the ordinary conversation surface');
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
      // Submission persists an ordinary pi session record under the manager root.
      const managerRoot = join(sandboxHome, '.local', 'state', 'pimote', 'manager');
      const mgrSessionDirs = existingSessionDirs(join(agentDir, 'sessions'), managerRoot);
      const mgrRecords = (await Promise.all(mgrSessionDirs.map((dir) => readdir(dir).catch(() => [])))).flat().filter((name) => name.endsWith('.jsonl'));
      assert(mgrRecords.length > 0, 'manager submission persisted a session record on disk');
    } else {
      console.log('  ⊝ manager LLM journey skipped — no jetson provider in models.json');
      softFailures.push('manager LLM (no provider)');
    }

    // ============================================================
    section('B — manager tool use (pimote_find_workspaces through the ports)');
    // ============================================================
    if (jetsonUsable) {
      const listNow = await probeA.listWorkspaces({ includeArchived: true, repin: true });
      const expectedCount = listNow.data.workspaces.length;
      await sendSessionPrompt('Call the pimote_find_workspaces tool now. After it returns, reply with ONLY the number of workspaces, nothing else.');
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

    // ============================================================
    section('B — manager tool use (pimote_find_workspaces nature filter)');
    // ============================================================
    if (jetsonUsable) {
      await sendSessionPrompt('Call the pimote_find_workspaces tool now with nature "persona". After it returns, reply with ONLY the word TEAMDONE, nothing else.');
      let sawListCall = false;
      let listDone = false;
      for (let i = 0; i < 90; i++) {
        await wait(1000);
        const state = await evalBrowser(
          `(() => {
            // Role-scoped: the user's own prompt names the tool and TEAMDONE.
            const assistant = Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ');
            const toolNames = Array.from(document.querySelectorAll('.tool-block .tool-name')).map((e) => e.textContent.trim());
            return { toolCall: toolNames.includes('pimote_find_workspaces'), done: /TEAMDONE/.test(assistant), tail: document.body.innerText.slice(-400) };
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
      soft(listDone, 'manager answered from the nature-filtered rows (TEAMDONE)', 'model reply unparseable or missing');
      await browser(['screenshot', join(shotsDir, '08b-manager-teamview.png')], { allowFailure: true });
    }

    // ============================================================
    section('B — manager abort');
    // ============================================================
    if (jetsonUsable) {
      await sendSessionPrompt('Count from 1 to 300 slowly, writing every number on its own line. Do not stop early.');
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

    // ============================================================
    section('B — manager session persists across connections (reload reattach)');
    // ============================================================
    // Sessions are server-owned: reload drops only the viewer, and the
    // reconnect restores the same persisted transcript. Needs an admitted
    // manager prompt, so it runs only with a reachable local model.
    if (jetsonUsable) {
      await browser(['reload']);
      await browser(['wait', 3000]);
      const restoredText = String(await evalBrowser(`Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ')`));
      assert(/PONG/i.test(restoredText), 'reconnect restores the same manager transcript (persisted, not ephemeral)');
    }

    // ============================================================
    section('B — disconnect during a run keeps processing (reconnect mid-run)');
    // ============================================================
    await sendSessionPrompt('Count from 1 to 30, one number per line, no other text. Do not stop early.');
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

    // ============================================================
    section('B — manager history reopening (old record resumes)');
    // ============================================================
    if (jetsonUsable) {
      await closeViewedSession();
      assert((await ensureManagerMode()) === true, 'manager area reachable again from the dashboard');
      await evalBrowser(
        `(() => { const b = Array.from(document.querySelectorAll('button')).find((x) => /Previous sessions/.test(x.textContent ?? '')); if (!b) return false; b.click(); return true; })()`,
      );
      await wait(1500);
      const recordClicked = await evalBrowser(
        `(() => { const row = Array.from(document.querySelectorAll('button')).find((b) => /PONG|Count from 1/.test(b.textContent ?? '')); if (!row) return 'no-record'; row.click(); return 'clicked'; })()`,
      );
      assert(recordClicked === 'clicked', `manager session list offers the old record (${recordClicked})`);
      await browser(['wait', 1500]);
      const resumedText = String(await evalBrowser(`Array.from(document.querySelectorAll('.assistant-message')).map((e) => e.innerText).join(' ')`));
      assert(/PONG/i.test(resumedText), 'selecting the old record resumes its transcript');
      await browser(['screenshot', join(shotsDir, '07b-manager-history.png')], { allowFailure: true });
      await closeViewedSession();
    }

    // ============================================================
    section('B — manager workspace tools (create_workspace kind persona → workspaces_changed → dashboard row)');
    // ============================================================
    if (jetsonUsable) {
      const personaName = 'zeta-guide';
      const personaPathC = join(await realpath(rootA), personaName);
      const reopenedForCreate = await openManagerHistoryRecord('PONG');
      assert(reopenedForCreate === 'clicked', `manager history record reopens for the persona tool run (${reopenedForCreate})`);
      await sendSessionPrompt(
        `Call the pimote_create_workspace tool now with kind "persona", name "${personaName}", parentPath ${JSON.stringify(rootA)}, description "Persona created through the manager chat". ` +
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
        const agentsMd = await readFile(join(personaPathC, 'AGENTS.md'), 'utf8').catch(() => '');
        assert(agentsMd.includes('kind: persona'), 'create_workspace (kind persona) materialized the persona (marker front matter on disk)');
        assert(agentsMd.includes('memory.md'), 'created persona prompt keeps the maintain-memory.md instruction');
        assert((await readFile(join(personaPathC, 'memory.md'), 'utf8').catch(() => '')).length > 0, 'created persona carries a memory.md stub');
        const delta = await probeA.waitForEvent('workspaces_changed', (e) => (e.changed ?? []).some((row) => row.path === personaPathC), 15_000).catch(() => null);
        assert(Boolean(delta), 'workspaces_changed delta broadcasts the new persona');
        await closeViewedSession();
        const rowSeen = await rowText(personaPathC);
        assert(rowSeen.includes(personaName), `dashboard workspace list shows the new persona row without reload (${rowSeen.slice(0, 60).replaceAll('\n', ' ')})`);
        assert((await rowIcon(personaPathC)) === 'persona', 'new dashboard row renders the persona icon');
        await browser(['screenshot', join(shotsDir, '09-manager-persona.png')], { allowFailure: true });

        // The team view through the chat: nature-filtered workspace rows.
        const reopened = await openManagerHistoryRecord('PONG');
        assert(reopened === 'clicked', 'manager history record reopens for the follow-up tool run');
        await sendSessionPrompt(
          `Call the pimote_find_workspaces tool now with nature "persona". After it returns, reply with ONLY the path value of the persona named "${personaName}", nothing else.`,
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
          if (state && String(state.assistant ?? '').includes(personaName)) {
            directory = String(state.assistant);
            break;
          }
          if (state && !state.tail.includes('Abort') && i > 30) {
            break;
          }
        }
        soft(sawListCall, 'manager rendered a pimote_find_workspaces tool call', 'model chose not to call the tool');
        assert(directory.includes(personaPathC), `list_workspaces (nature persona) reply carries the persona canonical path (${directory.slice(0, 80).replaceAll('\n', ' ')})`);
        await closeViewedSession();
      } else {
        await closeViewedSession();
      }
    } else {
      console.log('  ⊝ manager persona tools skipped — no jetson provider in models.json');
      softFailures.push('manager persona tools (no provider)');
    }

    // ============================================================
    section('B — missing member chip after disk deletion + restart');
    // ============================================================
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
    assert(reconnectList.success === true && reconnectList.data.workspaces.some((f) => f.path === zuluDir), 'probes reconnect after restart; list_workspaces serves the warm registry');
    await browser(['reload']);
    await browser(['wait', 3500]);
    await revealWorkspace(zuluDir);
    const missingChip = await evalBrowser(
      `(() => { const s = document.querySelector('[data-workspace-path="' + ${JSON.stringify(zuluDir)} + '"]'); const row = s?.closest('.group'); if (!row) return 'no-row'; const chip = Array.from(row.querySelectorAll('span[title]')).find(x => (x.getAttribute('title') ?? '').includes('missing')); return chip ? chip.textContent?.trim() : 'no-chip'; })()`,
    );
    assert(String(missingChip).includes('missing'), `missing member renders the warning chip (got "${missingChip}")`);
    await browser(['screenshot', join(shotsDir, '09-missing-chip.png')], { allowFailure: true });

    probeA.close();
    probeB.close();

    // ============================================================
    section('B — mobile dashboard (manager affordance)');
    // ============================================================
    await browser(['set', 'viewport', '390', '844']);
    await browser(['reload']);
    await browser(['wait', 2500]);
    const mobileText = String(await evalBrowser('document.body.innerText'));
    assert(mobileText.includes('alpha'), 'mobile dashboard shows the workspaces list fullscreen');
    const mobileToggle = await evalBrowser(
      `(() => { const b = document.querySelector('button[aria-label="Switch to the manager"]'); return b && getComputedStyle(b).display !== 'none' ? 'toggle' : 'none'; })()`,
    );
    assert(mobileToggle === 'toggle', 'mobile toolbar exposes the manager mode toggle');
    if (jetsonUsable) {
      await evalBrowser(`(() => { const b = document.querySelector('button[aria-label="Switch to the manager"]'); if (!b) return false; b.click(); return true; })()`);
      await browser(['wait', 400]);
      const composerVisible = await evalBrowser(
        `(() => ({ count: document.querySelectorAll('textarea[aria-label="Message the manager"]').length, visible: Array.from(document.querySelectorAll('textarea[aria-label="Message the manager"]')).some(t => t.offsetParent !== null) }))()`,
      );
      assert(composerVisible?.count >= 1 && composerVisible?.visible === true, 'manager mode composer is visible on mobile');
      await fillSelector('textarea[aria-label="Message the manager"]', 'Reply with exactly: MOBILE');
      await evalBrowser(`(() => { const b = document.querySelector('button[title="Send"]'); if (!b) return false; b.click(); return true; })()`);
      await browser(['wait', 1200]);
      const mobileConversation = await evalBrowser(
        `(() => { const t = document.querySelector('textarea[aria-label="Message"]'); return Boolean(t && t.offsetParent !== null); })()`,
      );
      assert(mobileConversation === true, 'mobile manager submission opens the ordinary conversation surface');
      await browser(['screenshot', join(shotsDir, '10-mobile-manager.png')], { allowFailure: true });
      await closeViewedSession();
    } else {
      soft(false, 'mobile manager sheet (conversation-driven)', 'no jetson provider — the sheet needs an admitted prompt');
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
