import { describe, expect, it } from 'vitest';
import { projectSubagentPanelRows } from './subagent-view-state.js';
import type { AgentPath, SubagentPanelSnapshot, SubagentPanelState } from './subagent-view-state.js';

const workerPath: AgentPath = ['worker'];
const scoutPath: AgentPath = ['worker', 'scout'];
const explorerPath: AgentPath = ['explorer'];

const snapshot: SubagentPanelSnapshot = {
  root: { sessionId: 'root-session', label: 'Main session' },
  nodes: [
    {
      path: workerPath,
      label: 'worker',
      task: 'Review auth callback ownership.',
      persona: 'reviewer',
      personaIcon: '◆',
      model: 'provider/model',
      thinkingLevel: 'cheap',
      state: 'running',
      activity: 'checking redirect ownership',
      usage: { inputTokens: 4200, outputTokens: 1100, costUsd: 0.04 },
      contextPercent: 31,
      channels: ['parent', 'scout'],
      waitingTargets: [scoutPath],
      hasChildren: true,
    },
    {
      path: scoutPath,
      label: 'scout',
      task: 'Confirm callback session mutation.',
      persona: 'scout',
      personaIcon: '⌕',
      model: 'provider/model',
      thinkingLevel: 'medium',
      state: 'waiting',
      activity: 'waiting for worker',
      usage: { inputTokens: 1800, outputTokens: 420, costUsd: 0.02 },
      contextPercent: 24,
      channels: ['worker', 'parent'],
      waitingTargets: [workerPath],
    },
    {
      path: explorerPath,
      label: 'explorer',
      task: 'Map repository structure.',
      persona: 'explorer',
      model: 'provider/model',
      thinkingLevel: 'cheap',
      state: 'idle',
      usage: { inputTokens: 1100, outputTokens: 380, costUsd: 0.01 },
      contextPercent: 12,
    },
  ],
};

const rootState: SubagentPanelState = {
  inspectedPath: null,
  openChildPaths: [],
};

describe('subagent tree projection', () => {
  it('projects metadata and open markers without adding the root to the hierarchy', () => {
    const rows = projectSubagentPanelRows(snapshot, {
      inspectedPath: scoutPath,
      openChildPaths: [workerPath],
    });

    expect(rows.map((row) => row.path)).not.toContainEqual([]);

    const worker = rows.find((row) => row.path.join('/') === 'worker');
    const scout = rows.find((row) => row.path.join('/') === 'worker/scout');
    expect(worker).toBeDefined();
    expect(scout).toBeDefined();

    expect(worker).toMatchObject({
      label: 'worker',
      depth: 0,
      viewOpen: true,
      inspected: false,
      openAction: 'show',
      metadata: expect.objectContaining({
        persona: 'reviewer',
        model: 'provider/model',
        state: 'running',
        contextPercent: 31,
        usage: { costUsd: 0.04 },
      }),
    });
    expect(scout).toMatchObject({
      label: 'scout',
      depth: 1,
      viewOpen: false,
      inspected: true,
      openAction: 'open',
      metadata: expect.objectContaining({ state: 'waiting', waitingTargets: [workerPath] }),
    });
  });

  it.each([
    ['running', true],
    ['waiting', true],
    ['idle', true],
    ['errored', false],
    ['dead', false],
  ] as const)('marks %s rows live=%s', (state, expectedLive) => {
    const rows = projectSubagentPanelRows({ ...snapshot, nodes: [{ ...snapshot.nodes[0], state }] }, rootState);

    expect(rows).toHaveLength(1);
    expect(rows[0].live).toBe(expectedLive);
  });
});
