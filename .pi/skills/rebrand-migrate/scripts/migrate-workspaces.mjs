#!/usr/bin/env node

import { readFile, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import {
  buildBrandContext,
  discoverScanRoots,
  exists,
  findRepositories,
  parseCommonArgs,
  readJsonIfPresent,
  runGit,
  writeFileAtomic,
  writeJsonAtomic,
} from './lib.mjs';

const USAGE = `Usage: node migrate-workspaces.mjs --to <new-name> [options]

Migrate hub manifests, AGENTS.md managed block markers, generated baselines,
and git refs (refs/<from>/* -> refs/<to>/*) across configured scan roots.
Dry-run by default; pass --apply to make changes.

Options:
  --from <name>           Old lowercase brand slug (default: pimote)
  --to <name>             New lowercase brand slug (required)
  --root <path>           Scan root to migrate (repeatable; defaults to config.json roots)
  --apply                 Apply changes (default: dry-run)
  --commit                Commit tracked hub manifest/AGENTS.md changes in hub repos
  --home <path>           Override home directory
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

function replaceManagedMarkers(text, from, to) {
  const oldOpen = `<!-- ${from}:members (managed block) -->`;
  const newOpen = `<!-- ${to}:members (managed block) -->`;
  const oldClose = `<!-- /${from}:members -->`;
  const newClose = `<!-- /${to}:members -->`;
  let next = text;
  if (next.includes(oldOpen)) {
    next = next.replaceAll(oldOpen, newOpen);
  }
  if (next.includes(oldClose)) {
    next = next.replaceAll(oldClose, newClose);
  }
  return next;
}

async function isTrackedInGit(repoPath, relPath) {
  try {
    const out = await runGit(repoPath, ['ls-files', '--error-unmatch', '--', relPath]);
    return out.trim().length > 0;
  } catch {
    return false;
  }
}

export async function migrateWorkspaces(options) {
  const ctx = buildBrandContext(options);
  const roots = await discoverScanRoots(ctx, options.roots);
  const oldHubMarker = `.${ctx.from}-hub.json`;
  const newHubMarker = `.${ctx.to}-hub.json`;
  const oldBaselineName = `${ctx.from}-generated-baseline.json`;
  const newBaselineName = `${ctx.to}-generated-baseline.json`;

  const { repos, hubs } = await findRepositories(roots, [oldHubMarker, newHubMarker]);
  const hubActions = [];
  const refActions = [];

  for (const hub of hubs) {
    const changes = [];
    const oldMarkerPath = join(hub, oldHubMarker);
    const newMarkerPath = join(hub, newHubMarker);
    const isGitRepo = await exists(join(hub, '.git'));
    const stagePaths = [];
    const commitPaths = [];

    if ((await exists(oldMarkerPath)) && !(await exists(newMarkerPath))) {
      const tracked = isGitRepo && (await isTrackedInGit(hub, oldHubMarker));
      changes.push({ kind: 'rename-manifest', from: oldHubMarker, to: newHubMarker, tracked });
      if (options.apply) {
        if (tracked) {
          await runGit(hub, ['mv', '--', oldHubMarker, newHubMarker]);
          commitPaths.push(oldHubMarker, newHubMarker);
        } else {
          await rename(oldMarkerPath, newMarkerPath);
        }
      }
    }

    const agentsPath = join(hub, 'AGENTS.md');
    if (await exists(agentsPath)) {
      const before = await readFile(agentsPath, 'utf8');
      const after = replaceManagedMarkers(before, ctx.from, ctx.to);
      if (after !== before) {
        const tracked = isGitRepo && (await isTrackedInGit(hub, 'AGENTS.md'));
        changes.push({ kind: 'update-agents-markers', file: 'AGENTS.md', tracked });
        if (options.apply) {
          await writeFileAtomic(agentsPath, after);
          if (tracked) {
            stagePaths.push('AGENTS.md');
            commitPaths.push('AGENTS.md');
          }
        }
      }
    }

    const oldBaselinePath = join(hub, '.git', 'info', oldBaselineName);
    const newBaselinePath = join(hub, '.git', 'info', newBaselineName);
    if (await exists(oldBaselinePath)) {
      const baseline = await readJsonIfPresent(oldBaselinePath);
      changes.push({ kind: 'migrate-baseline', from: oldBaselineName, to: newBaselineName });
      if (options.apply) {
        if (baseline && typeof baseline === 'object' && !Array.isArray(baseline)) {
          const nextBaseline = {};
          for (const [key, value] of Object.entries(baseline)) {
            const nextKey = key === oldHubMarker ? newHubMarker : key;
            const nextValue =
              key === 'AGENTS.md' && typeof value === 'string' ? replaceManagedMarkers(value, ctx.from, ctx.to) : value;
            nextBaseline[nextKey] = nextValue;
          }
          await writeJsonAtomic(newBaselinePath, nextBaseline);
          await rm(oldBaselinePath, { force: true });
        } else {
          await rename(oldBaselinePath, newBaselinePath);
        }
      }
    }

    if (options.apply && options.commit && isGitRepo && commitPaths.length > 0) {
      const uniqueStage = [...new Set(stagePaths)];
      if (uniqueStage.length > 0) {
        await runGit(hub, ['add', '--', ...uniqueStage]);
      }
      const uniqueCommit = [...new Set(commitPaths)];
      const staged = await runGit(hub, ['diff', '--cached', '--name-only', '--', ...uniqueCommit]);
      if (staged.trim().length > 0) {
        await runGit(hub, ['commit', '--only', '-m', `Migrate hub metadata from ${ctx.from} to ${ctx.to}`, '--', ...uniqueCommit]);
        changes.push({ kind: 'git-commit', paths: uniqueCommit });
      }
    }

    if (changes.length > 0) {
      hubActions.push({ path: hub, changes });
    }
  }

  const oldRefPrefix = `refs/${ctx.from}/`;
  const newRefPrefix = `refs/${ctx.to}/`;

  for (const repo of repos) {
    let rawRefs = '';
    try {
      rawRefs = await runGit(repo, ['for-each-ref', '--format=%(refname)%09%(objectname)', oldRefPrefix]);
    } catch {
      continue;
    }
    const entries = rawRefs
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [ref, oid] = line.split('\t');
        return { fromRef: ref, toRef: `${newRefPrefix}${ref.slice(oldRefPrefix.length)}`, oid };
      });
    if (entries.length === 0) {
      continue;
    }

    const migrated = [];
    for (const entry of entries) {
      let existingTarget = '';
      try {
        existingTarget = (await runGit(repo, ['rev-parse', '--verify', '--quiet', entry.toRef])).trim();
      } catch {
        existingTarget = '';
      }
      if (existingTarget && existingTarget !== entry.oid) {
        throw new Error(`Ref conflict in ${repo}: ${entry.toRef} already points to ${existingTarget}, expected ${entry.oid}`);
      }
      if (options.apply) {
        if (!existingTarget) {
          await runGit(repo, ['update-ref', entry.toRef, entry.oid]);
        }
        await runGit(repo, ['update-ref', '-d', entry.fromRef, entry.oid]);
      }
      migrated.push(entry);
    }

    refActions.push({ path: repo, count: migrated.length, refs: migrated });
  }

  return {
    applied: options.apply,
    from: ctx.from,
    to: ctx.to,
    roots,
    hubs: hubActions,
    refs: refActions,
  };
}

function formatSummary(result) {
  const mode = result.applied ? 'APPLIED' : 'DRY RUN';
  const lines = [`[${mode}] Workspace migration (${result.from} -> ${result.to})`];
  lines.push(`Scan roots: ${result.roots.length > 0 ? result.roots.join(', ') : '(none)'}`);
  lines.push(`Hubs updated: ${result.hubs.length}`);
  for (const hub of result.hubs) {
    lines.push(`  - ${hub.path}: ${hub.changes.map((c) => c.kind).join(', ')}`);
  }
  lines.push(`Repos with refs migrated: ${result.refs.length}`);
  for (const repo of result.refs) {
    lines.push(`  - ${repo.path}: ${repo.count} ref(s)`);
  }
  return lines.join('\n');
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    commit: { flag: '--commit', type: 'boolean', default: false },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const result = await migrateWorkspaces(options);
  console.log(options.json ? JSON.stringify(result, null, 2) : formatSummary(result));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
