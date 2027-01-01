import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { seedSessionDir } from '../../tools/manual-test/lib/session-dir.mjs';

async function copyOpenTranscripts(refs, agent) {
  const paths = new Set();
  for (const { workspacePath, id } of refs) {
    const dir = seedSessionDir('/input/sessions', workspacePath);
    try {
      if (!(await lstat(dir)).isDirectory()) {
        continue;
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
    const destination = seedSessionDir(join(agent, 'sessions'), workspacePath);
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(`${id}.jsonl`)) {
        continue;
      }
      await mkdir(destination, { recursive: true });
      await copyFile(join(dir, entry.name), join(destination, entry.name));
      paths.add(workspacePath);
    }
  }
  return [...paths];
}

async function transcripts(root, before, agent, paths) {
  const Index = before
    ? (await import(`${root}/server/dist/session-summaries.js`)).SessionSummaryIndex
    : (await import(`${root}/server/dist/conversation-summaries.js`)).ConversationSummaryIndex;
  const index = new Index(agent);
  const rows = [];
  for (const path of paths) {
    rows.push(...(await index.list(path, { failOnError: true })));
  }
  return rows.sort((a, b) => a.id.localeCompare(b.id));
}

export async function rehearse({ home, stateDir, config, env, root, previousRoot, inventory, compare, migrate }) {
  await cp('/input/state', stateDir, {
    recursive: true,
    filter: async (file) => {
      const info = await lstat(file);
      return info.isDirectory() || info.isFile();
    },
  });
  const { sessionDoneCriteria, conversationDoneCriteria } = JSON.parse(await readFile('/input/config.json', 'utf8'));
  // A missing scan root suppresses orphan sweeps: the sandbox contains no user repositories.
  await writeFile(config, JSON.stringify({ roots: [join(home, 'not-mounted')], sessionDoneCriteria, conversationDoneCriteria, updateCheck: false }));
  const before = await inventory(true);
  assert(before.users.length || before.archive.length || Object.keys(before.history).length, 'No pre-upgrade user, archive or change-history data found');
  const paths = await copyOpenTranscripts(before.refs, env.PI_CODING_AGENT_DIR);
  before.transcripts = await transcripts(previousRoot, true, env.PI_CODING_AGENT_DIR, paths);
  console.log(
    `Offline snapshot: ${before.users.length} profiles, ${before.transcripts.length} open Pi transcripts, ${before.archive.length} archives, ${Object.keys(before.history).length} histories`,
  );
  const boot = async () => {
    await migrate();
    try {
      await promisify(execFile)(process.execPath, [join(import.meta.dirname, 'storage-boot.mjs')], { env, cwd: home, timeout: 60_000 });
    } catch {
      throw new Error('Isolated storage startup failed before the profile checkpoint');
    }
    return { ...(await inventory(false)), transcripts: await transcripts(root, false, env.PI_CODING_AGENT_DIR, paths) };
  };
  const after = await boot();
  compare('installed state', before, after);
  compare('second storage startup', after, await boot());
}
