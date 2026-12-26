#!/usr/bin/env node

import { mkdir, readdir, readFile, rename, rm } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';
import {
  buildBrandContext,
  encodeSessionDirName,
  exists,
  isDirectory,
  parseCommonArgs,
  rewriteBrandPaths,
  writeFileAtomic,
} from './lib.mjs';

const USAGE = `Usage: node migrate-transcripts.mjs --to <new-name> [options]

Migrate Pi session directories and JSONL transcripts under ~/.pi/agent/sessions:
  1. Rename encoded session directories referencing old XDG dirs
  2. Rewrite header cwd & parentSession paths
  3. Rewrite semantic customType entries, attachment cache paths, and tool names

Dry-run by default; pass --apply to make changes.

Options:
  --from <name>           Old lowercase brand slug (default: pimote)
  --to <name>             New lowercase brand slug (required)
  --all-tools             Rewrite every <from>_* tool call/result name (default: semantic tool names only)
  --paths-only            Only rename session dirs and rewrite header cwd/parentSession
  --apply                 Apply changes (default: dry-run)
  --home <path>           Override home directory
  --agent-dir <path>      Override Pi agent directory (default: ~/.pi/agent)
  --json                  Emit machine-readable JSON
  -h, --help              Show this help
`;

function encodedDirPairs(ctx) {
  return [
    [ctx.fromDirs.state, ctx.toDirs.state],
    [ctx.fromDirs.config, ctx.toDirs.config],
    [ctx.fromDirs.cache, ctx.toDirs.cache],
    [ctx.fromDirs.data, ctx.toDirs.data],
  ].map(([oldDir, newDir]) => ({
    oldPrefix: encodeSessionDirName(oldDir, ctx.home).slice(0, -2),
    newPrefix: encodeSessionDirName(newDir, ctx.home).slice(0, -2),
  }));
}

function rewriteSessionDirName(dirName, pairs) {
  for (const { oldPrefix, newPrefix } of pairs) {
    if (dirName === `${oldPrefix}--` || dirName.startsWith(`${oldPrefix}-`)) {
      return `${newPrefix}${dirName.slice(oldPrefix.length)}`;
    }
  }
  return dirName;
}

function rewriteParentSessionPath(parentPath, ctx, pairs) {
  if (typeof parentPath !== 'string') {
    return parentPath;
  }
  const sessionsRoot = resolve(join(ctx.agentDir, 'sessions'));
  const resolved = resolve(parentPath);
  if (!resolved.startsWith(sessionsRoot + sep)) {
    return parentPath;
  }
  const rel = resolved.slice(sessionsRoot.length + 1);
  const slashIdx = rel.indexOf(sep);
  if (slashIdx === -1) {
    return parentPath;
  }
  const dirName = rel.slice(0, slashIdx);
  const nextDir = rewriteSessionDirName(dirName, pairs);
  return nextDir === dirName ? parentPath : join(sessionsRoot, nextDir, rel.slice(slashIdx + 1));
}

function customTypeMap(from, to) {
  return new Map([
    [`${from}-task-workspace`, `${to}-task-workspace`],
    [`${from}:session-message`, `${to}:session-message`],
    [`${from}:voice:interrupt`, `${to}:voice:interrupt`],
    [`${from}:chat-post`, `${to}:chat-post`],
    [`${from}:chat-post-handled`, `${to}:chat-post-handled`],
    [`${from}:chat-post-rewound`, `${to}:chat-post-rewound`],
    [`${from}:shared-chat`, `${to}:shared-chat`],
  ]);
}

function rewriteToolName(name, from, to, allTools) {
  if (typeof name !== 'string') {
    return name;
  }
  if (allTools) {
    const prefix = `${from}_`;
    return name.startsWith(prefix) ? `${to}_${name.slice(prefix.length)}` : name;
  }
  if (name === `${from}_ask_manager`) {
    return `${to}_ask_manager`;
  }
  return name;
}

function rewriteAttachmentPathsInText(text, from, to) {
  if (typeof text !== 'string') {
    return text;
  }
  const oldSegment = `/${from}/attachments/`;
  const newSegment = `/${to}/attachments/`;
  return text.includes(oldSegment) ? text.replaceAll(oldSegment, newSegment) : text;
}

function transformTranscriptEntry(entry, ctx, pairs, typeMap, options) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    return false;
  }
  let changed = false;

  if (entry.type === 'session') {
    if (typeof entry.cwd === 'string') {
      const nextCwd = rewriteBrandPaths(entry.cwd, ctx);
      if (nextCwd !== entry.cwd) {
        entry.cwd = nextCwd;
        changed = true;
      }
    }
    if (typeof entry.parentSession === 'string') {
      const nextParent = rewriteParentSessionPath(entry.parentSession, ctx, pairs);
      if (nextParent !== entry.parentSession) {
        entry.parentSession = nextParent;
        changed = true;
      }
    }
    return changed;
  }

  if (options.pathsOnly) {
    return false;
  }

  if ((entry.type === 'custom' || entry.type === 'custom_message') && typeof entry.customType === 'string') {
    const mapped = typeMap.get(entry.customType);
    if (mapped) {
      entry.customType = mapped;
      changed = true;
    }
    if (entry.customType === `${ctx.to}-task-workspace` && entry.data && typeof entry.data === 'object' && typeof entry.data.primary === 'string') {
      const nextPrimary = rewriteBrandPaths(entry.data.primary, ctx);
      if (nextPrimary !== entry.data.primary) {
        entry.data.primary = nextPrimary;
        changed = true;
      }
    }
  }

  if (entry.type === 'message' && entry.message && typeof entry.message === 'object') {
    const msg = entry.message;
    if (typeof msg.toolName === 'string') {
      const nextName = rewriteToolName(msg.toolName, ctx.from, ctx.to, options.allTools);
      if (nextName !== msg.toolName) {
        msg.toolName = nextName;
        changed = true;
      }
    }
    if (typeof msg.content === 'string') {
      const nextText = rewriteAttachmentPathsInText(msg.content, ctx.from, ctx.to);
      if (nextText !== msg.content) {
        msg.content = nextText;
        changed = true;
      }
    } else if (Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== 'object') {
          continue;
        }
        if (block.type === 'toolCall' && typeof block.name === 'string') {
          const nextName = rewriteToolName(block.name, ctx.from, ctx.to, options.allTools);
          if (nextName !== block.name) {
            block.name = nextName;
            changed = true;
          }
        }
        if (typeof block.text === 'string') {
          const nextText = rewriteAttachmentPathsInText(block.text, ctx.from, ctx.to);
          if (nextText !== block.text) {
            block.text = nextText;
            changed = true;
          }
        }
        if (typeof block.path === 'string') {
          const nextPath = rewriteAttachmentPathsInText(block.path, ctx.from, ctx.to);
          if (nextPath !== block.path) {
            block.path = nextPath;
            changed = true;
          }
        }
      }
    }
  }

  return changed;
}

async function mergeDirectory(sourceDir, targetDir) {
  await mkdir(targetDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const src = join(sourceDir, entry.name);
    const dst = join(targetDir, entry.name);
    if (await exists(dst)) {
      throw new Error(`Session file collision while merging directories: ${dst}`);
    }
    await rename(src, dst);
  }
  await rm(sourceDir, { recursive: true, force: true });
}

export async function migrateTranscripts(options) {
  const ctx = buildBrandContext(options);
  const sessionsRoot = join(ctx.agentDir, 'sessions');
  const pairs = encodedDirPairs(ctx);
  const typeMap = customTypeMap(ctx.from, ctx.to);

  const dirRenames = [];
  const fileRewrites = [];

  if (!(await isDirectory(sessionsRoot))) {
    return { applied: options.apply, from: ctx.from, to: ctx.to, sessionsRoot, dirRenames, fileRewrites };
  }

  const dirEntries = (await readdir(sessionsRoot, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of dirEntries) {
    const nextName = rewriteSessionDirName(entry.name, pairs);
    if (nextName === entry.name) {
      continue;
    }
    const oldPath = join(sessionsRoot, entry.name);
    const newPath = join(sessionsRoot, nextName);
    const dstExists = await exists(newPath);
    dirRenames.push({ from: entry.name, to: nextName, merge: dstExists });
    if (options.apply) {
      if (dstExists) {
        await mergeDirectory(oldPath, newPath);
      } else {
        await rename(oldPath, newPath);
      }
    }
  }

  const scanDirs = (await readdir(sessionsRoot, { withFileTypes: true }))
    .filter((e) => e.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const dirEntry of scanDirs) {
    const dirPath = join(sessionsRoot, dirEntry.name);
    const files = (await readdir(dirPath)).filter((f) => f.endsWith('.jsonl')).sort();
    for (const file of files) {
      const filePath = join(dirPath, file);
      const raw = await readFile(filePath, 'utf8');
      const hadTrailingNewline = raw.endsWith('\n');
      const lines = (hadTrailingNewline ? raw.slice(0, -1) : raw).split('\n');
      let changedLines = 0;
      const outLines = lines.map((line) => {
        if (!line.trim()) {
          return line;
        }
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          return line;
        }
        const changed = transformTranscriptEntry(parsed, ctx, pairs, typeMap, options);
        if (!changed) {
          return line;
        }
        changedLines += 1;
        return JSON.stringify(parsed);
      });

      if (changedLines > 0) {
        fileRewrites.push({ path: filePath, changedLines });
        if (options.apply) {
          await writeFileAtomic(filePath, outLines.join('\n') + (hadTrailingNewline ? '\n' : ''));
        }
      }
    }
  }

  return {
    applied: options.apply,
    from: ctx.from,
    to: ctx.to,
    sessionsRoot,
    dirRenames,
    fileRewrites,
  };
}

function formatSummary(result) {
  const badge = result.applied ? 'APPLIED' : 'DRY RUN';
  const lines = [`[${badge}] Transcript migration (${result.from} -> ${result.to})`];
  lines.push(`Sessions root: ${result.sessionsRoot}`);
  lines.push(`Session directories renamed: ${result.dirRenames.length}`);
  for (const dir of result.dirRenames) {
    lines.push(`  - ${dir.from} -> ${dir.to}${dir.merge ? ' (merge)' : ''}`);
  }
  lines.push(`Transcript files rewritten: ${result.fileRewrites.length}`);
  for (const file of result.fileRewrites) {
    lines.push(`  - ${file.path} (${file.changedLines} line(s))`);
  }
  return lines.join('\n');
}

async function main() {
  const options = parseCommonArgs(process.argv.slice(2), {
    allTools: { flag: '--all-tools', type: 'boolean', default: false },
    pathsOnly: { flag: '--paths-only', type: 'boolean', default: false },
  });
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const result = await migrateTranscripts(options);
  console.log(options.json ? JSON.stringify(result, null, 2) : formatSummary(result));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
