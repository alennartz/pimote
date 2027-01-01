import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

function historyModule(root, before, name) {
  return import(pathToFileURL(join(root, 'server/dist', before ? 'session-change-history' : 'conversation-change-history', `${name}.js`)));
}

export async function seedHistory({ previousRoot, stateDir, workspacePath, id, sessionFile }) {
  const { SessionChangeRecorder } = await historyModule(previousRoot, true, 'recorder');
  const recorder = new SessionChangeRecorder({ stateDir, workspaces: { readHistoryWorkspace: async () => ({ kind: 'none' }) } });
  await recorder.ensureBaseline(id, workspacePath, sessionFile);
  const file = join(workspacePath, 'README.md');
  await writeFile(file, 'Recorded change\n');
  await recorder.capture(id, { sessionId: id, messageEntryId: 'asst-0001' }, { cwd: workspacePath, sessionFilePath: sessionFile });
  // A successful review must come from the retained trees, not the current worktree.
  await writeFile(file, 'Later edit\n');
}

export async function historySnapshot(root, before, stateDir, fixtureId) {
  const { HistoryLog } = await historyModule(root, before, 'log');
  const log = new HistoryLog(stateDir);
  const ids = await log.listRoots().catch((error) => {
    if (error.code !== 'ENOENT') {
      throw error;
    }
    return [];
  });
  const history = Object.create(null);
  for (const id of ids.sort()) {
    const state = await log.read(id);
    assert(state, 'Unreadable change history');
    // Compare ordered points, Git tree IDs and source associations without logging paths or loading every history into memory.
    const normalized = JSON.stringify(state, (_, value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return value;
      }
      return Object.fromEntries(
        Object.entries(value)
          .map(([key, v]) => [{ rootSessionId: 'rootConversationId', sessionId: 'conversationId' }[key] ?? key, v])
          .sort(([a], [b]) => a.localeCompare(b)),
      );
    });
    history[id] = createHash('sha256').update(normalized).digest('hex');
  }
  if (!fixtureId) {
    return { history };
  }
  const { ChangeHistoryReview } = await historyModule(root, before, 'review');
  const { SessionChangeRecorder, ConversationChangeRecorder } = await historyModule(root, before, 'recorder');
  const recorder = before ? new SessionChangeRecorder({ stateDir }) : new ConversationChangeRecorder({ stateDir });
  const recorded = await recorder.read(fixtureId);
  const reviewer = new ChangeHistoryReview(recorder);
  let review = null;
  if (recorded?.points.length >= 2) {
    const [baseline, edit] = recorded.points;
    const comparison = await reviewer.compare(
      fixtureId,
      recorded.id,
      baseline.id,
      edit.id,
      recorded.scope.map(({ id }) => id),
    );
    const repo = comparison.repositories[0];
    if (repo?.kind === 'available' && repo.files.length) {
      review = await reviewer.getPatch(fixtureId, recorded.id, baseline.id, edit.id, repo.checkoutId, repo.files[0].key);
    }
  }
  if (before) {
    assert.match(review?.patch ?? '', /\+Recorded change/, 'Baseline did not retain a readable Git patch');
  }
  return { history, review };
}
