// After npm run build:shared, run node tools/manual-test/live-mentions.mjs [--busy] and open /sessions.
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer } from 'vite';
import { WebSocketServer } from 'ws';

const busy = process.argv.includes('--busy');
const sessionId = 'search';
const workspacePath = '/work/atlas';
const team = [
  ['index', 'Build the prefix index', 'Indexing 18,240 entries', 1.72],
  ['ranking', 'Tune match scoring', 'Comparing exact and fuzzy hits', 0.63],
  ['client', 'Wire up the search box', 'Updating Search.svelte', 2.14],
  ['a11y', 'Check keyboard navigation', 'Testing focus on Escape', 0.32],
  ['bench', 'Measure query latency', 'Running cold-cache trials', 1.25],
  ['tests', 'Cover the new search flow', 'Checking empty results', 0.79],
];
const nodes = team.map(([name, task, activity, cost], i) => ({
  path: [name],
  sessionId: name,
  incarnation: 'first',
  state: 'running',
  task,
  activity,
  model: 'GPT-6.3 Astra',
  contextFill: 12 + i * 3,
  channels: [],
  waitingFor: [],
  hasSubgroup: false,
  held: false,
  usage: { cost, turns: 5 + i, input: 8200, output: 2300, cacheRead: 0, cacheWrite: 0 },
}));
const board = { boardId: 'search-team', parentPath: [], members: ['parent', ...team.map(([name]) => name)], latest: 0 };
const exchanges = [
  ['index', 'ranking'],
  ['ranking', 'bench'],
  ['bench', 'parent'],
  ['parent', 'client', 'tests'],
  ['tests', 'index'],
  ['ranking', 'client'],
  ['client', 'a11y'],
  ['a11y', 'parent'],
  ['parent', 'index', 'ranking', 'bench'],
];
const text = (role, text) => ({ role, content: [{ type: 'text', text }] });
const messages = [
  text('user', 'Make workspace search feel instant, even with a large directory. Check keyboard navigation and measure the difference.'),
  text('assistant', 'The current search walks the entire directory on every keystroke. I’ll compare a prefix index against that baseline.'),
  { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'read', toolName: 'read', args: { path: 'src/search/rank.ts' } }] },
  text('assistant', 'Exact matches now come first. The team is checking how the new ranking behaves with short queries and duplicate names.'),
];
const state = {
  sessionId,
  sessionName: 'Workspace search',
  cwd: workspacePath,
  isStreaming: true,
  isCompacting: false,
  model: { provider: 'openai', id: 'astra', name: 'GPT-6.3 Astra' },
  thinkingLevel: 'high',
  availableThinkingLevels: ['high'],
  autoCompactionEnabled: true,
  messageCount: messages.length,
};
const meta = { gitBranch: 'search-index', contextUsage: { percent: 36, contextWindow: 256_000 }, lifetimeCostUsd: 4.31 };
const row = { sessionId, workspacePath, phase: 'working', since: Date.now() - 420_000, revision: '1' };

const socket = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(socket, 'listening');
socket.on('connection', (ws) => {
  const send = (event) => ws.send(JSON.stringify(event));
  send({ type: 'user_sessions_changed', fresh: false, sessions: [{ sessionId, workspacePath }], order: [sessionId] });
  let sequence = 0;
  function publish(author, ...mentions) {
    const post = { author, mentions, boardId: board.boardId, message: mentions.map((id) => `@${id}`).join(' '), kind: 'post', timestamp: Date.now(), sequence: ++sequence };
    send({ type: 'subagent_board_post', sessionId, cursor: sequence, post });
  }
  const timers = busy
    ? [380, 510, 670, 890].map((ms, i) => {
        let turn = i;
        return setInterval(() => {
          publish(...exchanges[turn % exchanges.length]);
          turn += 4;
        }, ms);
      })
    : [setInterval(() => publish(...exchanges[sequence % exchanges.length]), 2300)];
  if (busy) {
    timers.push(
      setInterval(() => {
        publish('tests', 'index', 'ranking', 'a11y');
        publish('index', 'tests', 'client');
        publish('bench', 'parent', 'ranking');
        publish('client', 'bench', 'tests');
      }, 4100),
    );
  }
  ws.on('close', () => timers.forEach(clearInterval));
  ws.on('message', (data) => {
    const { id, type } = JSON.parse(data);
    if (type === 'open_session') {
      send({ type: 'full_resync', sessionId, state, messages, cursor: 0 });
      send({ type: 'subagent_snapshot', sessionId, nodes, ready: true, sequence: 1 });
      send({ type: 'subagent_boards', sessionId, boards: [board] });
      send({ id, success: true, data: { sessionId, workspacePath, meta } });
    } else if (type === 'get_rotation') {
      send({ id, success: true, data: { autoAdvance: false, rows: [row], tasks: [], archives: [] } });
    } else {
      send({ id, success: false, error: 'Not part of the Live overview preview' });
    }
  });
});

process.chdir(fileURLToPath(new URL('../../client/', import.meta.url)));
const vite = await createServer({ server: { host: '127.0.0.1', proxy: { '/ws': { target: `ws://127.0.0.1:${socket.address().port}`, ws: true } } } });
await vite.listen();
console.log(`${vite.resolvedUrls.local[0]}sessions`);
