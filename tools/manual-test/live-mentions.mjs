// After npm run build, run node tools/manual-test/live-mentions.mjs [--busy | --roaming] and open /conversations.
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createServer, preview } from 'vite';
import { WebSocketServer } from 'ws';
import { builtinThemeDefinitions, resolveThemeDefinitions } from '../../server/dist/theme-catalog.js';

const roaming = process.argv.includes('--roaming') ? await import('./roaming.mjs') : null;

const { themes, diagnostics } = resolveThemeDefinitions(builtinThemeDefinitions().map((definition) => ({ definition, source: 'builtin', path: definition.id })));
const catalog = { themes, diagnostics, defaultThemeId: 'pimote/dark', revision: 1 };

const busy = process.argv.includes('--busy');
const text = (role, text) => ({ role, content: [{ type: 'text', text }] });
const conversations = roaming?.rooms ?? [
  {
    conversationId: 'search',
    conversationName: 'Workspace search',
    workspacePath: '/work/atlas',
    gitBranch: 'search-index',
    percent: 36,
    cost: 4.31,
    minutes: 7,
    messages: [
      text('user', 'Make workspace search feel instant, even with a large directory. Check keyboard navigation and measure the difference.'),
      text('assistant', 'The current search walks the entire directory on every keystroke. I’ll compare a prefix index against that baseline.'),
      { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'read', toolName: 'read', args: { path: 'src/search/rank.ts' } }] },
      text('assistant', 'Exact matches now come first. The team is checking how the new ranking behaves with short queries and duplicate names.'),
    ],
    team: [
      ['index', 'Build the prefix index', 'Indexing 18,240 entries', 1.72],
      ['ranking', 'Tune match scoring', 'Comparing exact and fuzzy hits', 0.63],
      ['client', 'Wire up the search box', 'Updating Search.svelte', 2.14],
      ['a11y', 'Check keyboard navigation', 'Testing focus on Escape', 0.32],
      ['bench', 'Measure query latency', 'Running cold-cache trials', 1.25],
      ['tests', 'Cover the new search flow', 'Checking empty results', 0.79],
    ],
    intervals: [380, 510, 670, 890],
    quiet: 2300,
    burst: 4100,
    exchanges: [
      ['index', 'ranking'],
      ['ranking', 'bench'],
      ['bench', 'parent'],
      ['parent', 'client', 'tests'],
      ['tests', 'index'],
      ['ranking', 'client'],
      ['client', 'a11y'],
      ['a11y', 'parent'],
      ['parent', 'index', 'ranking', 'bench'],
    ],
    simultaneous: [
      ['tests', 'index', 'ranking', 'a11y'],
      ['index', 'tests', 'client'],
      ['bench', 'parent', 'ranking'],
      ['client', 'bench', 'tests'],
    ],
  },
  {
    conversationId: 'sync',
    conversationName: 'Offline sync',
    workspacePath: '/work/fieldnotes',
    gitBranch: 'offline-edits',
    percent: 52,
    cost: 7.18,
    minutes: 12,
    messages: [
      text('user', 'Let people edit notes on the train. Make sure two devices can reconnect without losing changes or duplicating notes.'),
      text('assistant', 'I reproduced the duplicate with two queued saves of the same note. Both devices replay the edit after reconnecting.'),
      { role: 'assistant', content: [{ type: 'tool_call', toolCallId: 'read', toolName: 'read', args: { path: 'src/sync/outbox.ts' } }] },
      text('assistant', 'Each edit now keeps its original ID across retries. I’m checking that a second device can still merge changes made while the first was offline.'),
    ],
    team: [
      ['storage', 'Persist pending edits', 'Migrating the local queue', 0.92],
      ['merge', 'Resolve concurrent changes', 'Replaying edits from two devices', 1.83],
      ['api', 'Deduplicate retries', 'Checking edit IDs on the server', 0.57],
      ['mobile', 'Show pending sync status', 'Updating the notes list', 1.37],
      ['tests', 'Test interrupted saves', 'Simulating a dropped connection', 2.08],
    ],
    intervals: [420, 580, 725, 950],
    quiet: 1950,
    burst: 5300,
    exchanges: [
      ['tests', 'api'],
      ['mobile', 'storage'],
      ['merge', 'api', 'parent'],
      ['storage', 'tests'],
      ['api', 'merge'],
      ['parent', 'storage', 'mobile'],
      ['merge', 'tests'],
      ['tests', 'mobile', 'parent'],
      ['storage', 'merge'],
    ],
    simultaneous: [
      ['storage', 'merge', 'mobile'],
      ['merge', 'api', 'tests'],
      ['parent', 'tests', 'storage'],
      ['mobile', 'api'],
    ],
  },
];
const rows = conversations.map(({ conversationId, workspacePath, minutes = 0, board, durable }) => ({
  conversationId,
  workspacePath,
  phase: board ? 'active' : 'working',
  durable,
  teamName: board ? roaming.preview.board : undefined,
  since: Date.now() - minutes * 60_000,
  revision: '1',
}));

function openConversation(send, id, conversation) {
  const { conversationId, conversationName, workspacePath, messages, team, gitBranch, percent, cost, intervals, quiet, burst, exchanges, simultaneous } = conversation;
  const state = {
    conversationId,
    conversationName,
    cwd: workspacePath,
    isStreaming: !conversation.board,
    isCompacting: false,
    model: { provider: 'openai', id: 'astra', name: 'GPT-6.3 Astra' },
    thinkingLevel: 'high',
    availableThinkingLevels: ['high'],
    autoCompactionEnabled: true,
    messageCount: messages.length,
  };
  const meta = { durable: conversation.durable, team: conversation.board, gitBranch, contextUsage: { percent, contextWindow: 256_000 }, lifetimeCostUsd: cost };
  const nodes = team.map(([name, task, activity, price], i) => ({
    path: [name],
    conversationId: `${conversationId}-${name}`,
    incarnation: 'first',
    state: 'running',
    task,
    activity,
    model: state.model.name,
    contextFill: 12 + i * 3,
    channels: [],
    waitingFor: [],
    hasSubgroup: false,
    held: false,
    usage: { cost: price, turns: 5 + i, input: 8200, output: 2300, cacheRead: 0, cacheWrite: 0 },
  }));
  const board = { boardId: `${conversationId}-team`, parentPath: [], members: ['parent', ...team.map(([name]) => name)], latest: 0 };
  send({ type: 'full_resync', conversationId, state, messages, cursor: 0 });
  if (nodes.length) {
    send({ type: 'subagent_snapshot', conversationId, nodes, ready: true, sequence: 1 });
    send({ type: 'subagent_boards', conversationId, boards: [board] });
  }
  send({ id, success: true, data: { conversationId, workspacePath, meta } });
  if (!nodes.length) {
    return () => {};
  }

  let sequence = 0;
  function publish([author, ...mentions]) {
    const post = { author, mentions, boardId: board.boardId, message: mentions.map((name) => `@${name}`).join(' '), kind: 'post', timestamp: Date.now(), sequence: ++sequence };
    send({ type: 'subagent_board_post', conversationId, cursor: sequence, post });
  }
  const streams = busy && intervals ? intervals : [quiet];
  const timers = streams.map((ms, i) => {
    let turn = i;
    return setInterval(() => {
      publish(exchanges[turn % exchanges.length]);
      turn += streams.length;
    }, ms);
  });
  if (busy && simultaneous) {
    timers.push(setInterval(() => simultaneous.forEach(publish), burst));
  }
  return () => timers.forEach(clearInterval);
}

const socket = new WebSocketServer({ host: '127.0.0.1', port: 0 });
await once(socket, 'listening');
socket.on('connection', (ws) => {
  const send = (event) => ws.send(JSON.stringify(event));
  const active = new Map();
  send({
    type: 'user_conversations_changed',
    fresh: false,
    conversations: rows.map(({ conversationId, workspacePath }) => ({ conversationId, workspacePath })),
    order: rows.map((row) => row.conversationId),
  });
  ws.on('close', () => active.forEach((stop) => stop()));
  ws.on('message', (data) => {
    let command;
    try {
      command = JSON.parse(data);
    } catch {
      ws.close(1007);
      return;
    }
    if (!command || typeof command !== 'object') {
      return;
    }
    const { id, type, conversationId } = command;
    const conversation = conversations.find((item) => item.conversationId === conversationId);
    if (type === 'open_conversation' && conversation) {
      active.get(conversationId)?.();
      active.set(conversationId, openConversation(send, id, conversation));
      if (roaming && active.size === conversations.length && !active.has('visits')) {
        active.set('visits', roaming.play(send));
      }
    } else if (type === 'conversation_directory' && roaming) {
      send({ id, success: true, data: roaming.directory(conversationId) });
    } else if (type === 'get_theme_catalog') {
      send({ id, success: true, data: catalog });
    } else if (type === 'get_rotation') {
      send({ id, success: true, data: { autoAdvance: false, rows, tasks: [], archives: [] } });
    } else {
      send({ id, success: false, error: 'Not part of the Live overview preview' });
    }
  });
});

process.chdir(fileURLToPath(new URL('../../client/', import.meta.url)));
if (roaming) {
  process.env.VITE_LIVE_ROAMING = '1';
}
function simulate(server) {
  server.middlewares.use((req, res, next) => {
    if (req.url !== '/') {
      next();
      return;
    }
    res.writeHead(302, { Location: '/conversations' });
    res.end();
  });
  server.middlewares.use('/__roaming', (_req, res) => {
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(roaming.preview));
  });
  server.middlewares.use('/_federation/status', (_req, res) => {
    res.statusCode = 404;
    res.end();
  });
}
const plugins = roaming ? [{ name: 'roaming-fixtures', configureServer: simulate, configurePreviewServer: simulate }] : [];
const server = { host: '127.0.0.1', proxy: { '/ws': { target: `ws://127.0.0.1:${socket.address().port}`, ws: true } } };
const vite = await createServer({ plugins, server });
await vite.listen();
console.log(`${vite.resolvedUrls.local[0]}conversations`);

// Only expose the bundled development client, never Vite's source or HMR endpoints.
if (roaming && process.env.ROAMING_PREVIEW_PORT) {
  const app = await preview({
    configFile: false,
    plugins,
    build: { outDir: process.env.ROAMING_PREVIEW_DIR ?? 'build' },
    preview: { ...server, strictPort: true, port: Number(process.env.ROAMING_PREVIEW_PORT) },
  });
  console.log(`${app.resolvedUrls.local[0]}conversations`);
}
