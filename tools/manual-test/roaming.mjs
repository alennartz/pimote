const board = 'team-df199402-9e6f-4112-abb6-761ae1841415';
const team = { id: board, name: 'Release', revision: 1, workspacePath: '/teams/release', workspaces: [] };
const profiles = [
  ['architect', 'Architect', ['drafts', 'sync']],
  ['designer', 'Designer', ['mobile', 'sync']],
  ['manager', 'Manager', []],
].map(([id, name, visits]) => ({ id, name, visits }));
export const guestRuns = profiles.flatMap(({ id, name, visits }) => visits.map((conversationId) => ({ conversationId, agentId: id, name })));
const agents = profiles.map(({ id, name }) => ({ kind: 'agent', id, name, handle: id, workspacePath: `/agents/${id}` }));
team.members = agents;
export function directory(conversationId) {
  return { agents, teams: [team], humans: [], affinity: [], members: agents.filter((agent, i) => conversationId === board || profiles[i].visits.includes(conversationId)) };
}
const text = (role, value) => ({ role, content: [{ type: 'text', text: value }] });
function chat(id, title, gitBranch, percent, cost, minutes, request, response) {
  return {
    conversationId: id,
    conversationName: title,
    workspacePath: `/work/${id}`,
    gitBranch,
    percent,
    cost,
    minutes,
    team: [],
    messages: [text('user', request), text('assistant', response)],
  };
}
export const rooms = [
  chat(
    'drafts',
    'Restore unsent drafts',
    'draft-recovery',
    36,
    2.14,
    8,
    'Keep my draft when I switch chats or reload.',
    'Checking what happens when two tabs edit the same draft.',
  ),
  chat('mobile', 'Compact work queue', 'queue-height', 22, 0.63, 3, 'Keep the queue above the keyboard.', 'Testing the smallest screen in landscape.'),
  chat('sync', 'Sync across devices', 'handoff', 47, 1.32, 5, 'Let me pick up on my phone where I left off.', 'Syncing the cursor position with the draft revision.'),
  {
    ...chat('manager', 'Manager', null, 16, 0.94, 4, 'Is the release ready?', 'The migration passed. I’m waiting for the mobile checks.'),
    workspacePath: '/agents/manager',
    durable: true,
    team: [
      ['android', 'Test the upgrade', 'Restoring an old draft', 0.38],
      ['ios', 'Check handoff', 'Switching devices', 0.27],
    ],
    quiet: 6100,
    exchanges: [
      ['android', 'ios'],
      ['ios', 'parent'],
      ['parent', 'android'],
    ],
  },
  { conversationId: board, conversationName: team.name, workspacePath: team.workspacePath, team: [], messages: [], durable: true, board: true },
];

const script = [
  ['architect', 'drafts', 'Use the revision, not the tab’s clock.'],
  ['designer', 'sync', 'Restore the text selection, too.'],
  ['architect', board, '@designer Check a two-tab conflict?'],
  ['architect', 'sync', 'The same revision works on mobile.'],
  ['designer', 'mobile', 'The queue fits in one line.'],
  ['designer', board, '@manager The keyboard fix is ready.'],
  ['architect', 'drafts', 'Keep the older tab’s local copy.'],
  ['designer', 'sync', 'Put “Continue on phone” beside the draft.'],
  ['designer', board, '@architect Both drafts survived.'],
  ['designer', 'mobile', 'The touch targets still fit.'],
];
const progress = [
  ['drafts', 'Comparing the revision numbers from both tabs.'],
  ['sync', 'Checking the selection after a reconnect.'],
  ['mobile', 'Measuring the queue with the keyboard open.'],
  ['drafts', 'Replaying a save from an older tab.'],
  ['sync', 'Opening the saved draft on a second device.'],
  ['mobile', 'Running the portrait and landscape checks.'],
];
export function play(send) {
  let index = 0;
  let update = 0;
  let cursor = 1000;
  let timer;
  function next() {
    const [id, conversationId, line] = script[index++ % script.length];
    const author = agents.find((a) => a.id === id);
    send({
      type: 'message_end',
      conversationId,
      cursor: ++cursor,
      message: { ...text(conversationId === board ? 'assistant' : 'user', line), author, entryId: `visit-${index}`, createdAtMs: Date.now() },
    });
    const post = { agentId: id, name: author.name, text: line, conversationId, entryId: `visit-${index}` };
    if (conversationId === board) {
      const recipients = agents.flatMap(({ id, handle, name }) => (line.startsWith('@' + handle + ' ') ? [{ agentId: id, name }] : []));
      send({ ...post, type: 'team_exchange', boardName: team.name, recipients });
    } else {
      send({ ...post, type: 'guest_reply' });
    }
    if (index % 2 === 0) {
      const [room, message] = progress[update++ % progress.length];
      send({ type: 'message_end', conversationId: room, cursor: ++cursor, message: { ...text('assistant', message), entryId: `update-${update}`, createdAtMs: Date.now() } });
    }
    timer = setTimeout(next, 4200);
  }
  timer = setTimeout(next, 1400);
  return () => clearTimeout(timer);
}
export const boardName = team.name;
