const $ = (s) => document.querySelector(s);
const entities = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const esc = (s) => String(s).replaceAll(/[&<>"']/g, (char) => entities[char]);
const icon = (name, size = 17) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${window.inboxIcons[name]}</svg>`;
const btn = (action, body, cls = '', label = '') =>
  `<button type="button" data-go="${action}" class="${cls}" ${label ? `aria-label="${esc(label)}" title="${esc(label)}"` : ''}>${body}</button>`;
const ib = (action, ic, label) => btn(action, icon(ic, 18), 'ib', label);
const people = {
  iris: ['Iris', 'Product designer', 'I work on interaction design and accessibility, especially on small screens.'],
  manager: ['Manager', 'Coordination', 'I find workspaces, start tasks and keep track of what’s open.'],
  sage: ['Sage', 'Product lead', 'I turn user feedback into product decisions and keep the roadmap current.'],
  atlas: ['Atlas', 'Systems architect', 'I look after service boundaries, reliability and data ownership.'],
  pip: ['Pip', 'Release engineer', 'I track builds, release notes and rollouts.'],
  june: ['June', 'Researcher', 'I collect feedback and test early ideas with users.'],
};
const teams = { core: ['Pimote core', ['iris', 'sage', 'atlas']], release: ['Release crew', ['pip', 'atlas']] };
const work = {
  pimote: ['Pimote', 'Compact call controls'],
  speech: ['Speechmux', 'Reconnect on wake'],
  brain: ['Second Brain', 'Recall in the editor'],
  pi: ['My Pi', 'Shorter tool output'],
};
const links = [
  ['iris', 'pimote', 'Interaction design', ''],
  ['iris', 'speech', 'Voice UX', ''],
  ['sage', 'pimote', 'Roadmap', ''],
  ['core', 'pimote', 'Product reviews', ''],
  ['atlas', 'brain', 'Memory architecture', ''],
  ['atlas', 'speech', 'Streaming', ''],
  ['pip', 'pimote', 'Release checks', 'CI fails on main'],
  ['release', 'speech', 'Ship checklist', ''],
];
const logs = {
  iris: [
    ['me', 'Can you take a look at the call controls on mobile? The timer disappears when I open the keyboard.', '10:31', 'pimote'],
    ['iris', 'The timer lives in the header, which scrolls out of view. I’d keep it next to the mic instead.', '10:33'],
    ['me', 'Even when I’m typing?', '10:36'],
    ['iris', 'Yes. Collapse the waveform first. The timer and hang-up button stay put, so you can end a call without closing the keyboard.', '10:38'],
  ],
  manager: [
    ['me', 'What’s left for the mobile release?', '10:16'],
    ['manager', 'Two things: the call controls in Pimote and a reconnect fix in Speechmux. Atlas is looking at the second one.', '10:17', 'speech'],
  ],
  sage: [['sage', 'Should we include tablets in the first rollout?', '10:28', 'pimote']],
  atlas: [
    ['me', 'What happens when the phone wakes up after losing Wi-Fi?', '09:47'],
    ['atlas', 'The phone still has the call ID. I’m checking whether we reuse it on reconnect.', '09:48', 'speech'],
  ],
  pip: [['pip', 'The Android build failed on main. The signing key is missing on the new runner.', '09:12', 'pimote', 'watch']],
  june: [['june', 'Three people tried to mute from the lock screen.', 'Yesterday']],
  core: [
    ['sage', 'Can we keep the release focused on phone calls?', '09:29'],
    ['atlas', 'Yes. The desktop client can use the existing controls.', '09:30'],
    ['iris', 'I’ll check the layout with the keyboard open.', '09:37', 'pimote'],
  ],
  release: [
    ['pip', 'Android is blocked on signing.', '09:13'],
    ['atlas', 'I’ll update the runner before lunch.', '09:15'],
  ],
  pimote: [
    ['me', 'Make the call controls fit above the keyboard on a small phone.', '10:24'],
    ['code', 'The call bar takes two rows at 360 px. I can bring it down to one if I hide the timer or shrink the waveform. Which should I keep?', '10:29'],
    ['me', 'Can you take a look at the call controls on mobile? The timer disappears when I open the keyboard.', '10:31', 'iris'],
    ['iris', 'The timer lives in the header, which scrolls out of view. I’d keep it next to the mic instead.', '10:33', 'iris'],
  ],
  speech: [['code', 'I reproduced the disconnect after the phone sleeps for 30 seconds.', '09:41']],
  brain: [['code', 'The editor now finds notes by title. Should it also match their contents?', '09:07']],
  pi: [['code', 'Tool results now collapse after five lines.', 'Yesterday']],
};
const name = (id) => people[id]?.[0] || teams[id]?.[0] || work[id]?.[0] || 'Coding session';
function avatar(id) {
  return icon(work[id] ? 'code-xml' : teams[id] ? 'users' : id === 'manager' ? 'sparkles' : 'agent', mobile ? 20 : 16);
}
let room = '',
  mobile = innerWidth < 700,
  zoom = false,
  current = 'iris',
  screen = mobile ? 'list' : 'chat',
  collapsed = false,
  section = 'agents',
  modal = '',
  query = '',
  target = '',
  subject = '',
  linkKey = '',
  selected = [],
  context = '',
  filter = 'all',
  infoId = '',
  messageIndex = 0,
  queueOpen = false;
const drafts = {},
  unread = new Set(['sage', 'pip']),
  locked = new Set(),
  parked = new Set(),
  expanded = new Set(['pimote']),
  queue = new Set(['iris', 'pimote', 'sage', 'pip', 'speech']);
const isWork = () => !!work[current];
const pair = (a, w) => links.find((l) => l[0] === a && l[1] === w);
const line = (title, action = '') => `<div class="line">${title}${action}</div>`;
const summary = (id) => work[id]?.[1] || name(id);
const navRow = (id, desc, depth = 0) =>
  `<div class="entry ${id === current && (!mobile || screen === 'chat') ? 'chosen' : ''}" style="--depth:${depth}">${btn('open:' + id, avatar(id) + '<span class="grow"><b>' + esc(name(id)) + (unread.has(id) ? '<i class="dot"></i>' : '') + '</b><small class="cut">' + esc(desc) + '</small></span>', 'entry-main')}${ib('info:' + id, 'ellipsis', 'Manage ' + name(id))}</div>`;
function tree(ids) {
  return (
    `<div class="filters">${btn('filter:all', 'All', filter === 'all' ? 'active' : '')}${btn('filter:tasks', 'Tasks <small>1</small>', filter === 'tasks' ? 'active' : '')}${btn('filter:cleanup', 'Cleanup <small>0</small>', filter === 'cleanup' ? 'active' : '')}<div class="push"></div>${ib('expand', 'chevrons-down-up', 'Toggle all')}${ib('more', 'ellipsis', 'More workspace actions')}</div>` +
    (filter === 'cleanup'
      ? '<p class="empty">No tasks ready for cleanup.</p>'
      : `<div class="folder">${icon('chevron-down', 16)}${icon('folder', 16)}~/repos</div>` +
        ids
          .filter((id) => filter === 'all' || id === 'pimote')
          .map((id) => {
            const show = query || expanded.has(id);
            return `<div class="entry repo">${btn('branch:' + id, icon(show ? 'chevron-down' : 'chevron-right', 16) + avatar(id) + '<span class="grow"><b>' + esc(name(id)) + '</b><small>' + (id === 'pimote' ? '<span class="tag">1 task</span> ' : '') + (queue.has(id) ? '1 open &nbsp; You' : '') + '</small></span>', 'entry-main')}${ib('info:' + id, 'ellipsis', 'Manage ' + name(id))}</div>${show ? btn('open:' + id, icon(id === 'pimote' ? 'git-branch' : 'message-square', 15) + esc(work[id][1]), 'session ' + (id === current ? 'chosen' : '')) : ''}`;
          })
          .join(''))
  );
}
function toolbar() {
  if (mobile) {
    return `<div class="toolbar">${ib('settings', 'settings', 'Open Settings')}<b>Pimote</b><div class="push"></div>${btn('open:manager', icon('sparkles', 16) + 'Ask Manager', 'quiet')}${ib('create', 'plus', 'New')}</div>`;
  }
  return `<div class="toolbar">${ib('collapse', collapsed ? 'panel-left-open' : 'panel-left-close', collapsed ? 'Expand navigation' : 'Collapse navigation')}${btn('open:manager', '<img src="pimote.png" width="30" height="30" alt=""><span>Pimote</span>', 'brand', 'Ask Manager')}${ib('live', 'layout-grid', 'Live overview')}${ib('phone', 'phone', 'Call interpreter')}${ib('create', 'plus', 'New')}${ib('settings', 'settings', 'Open Settings')}</div>`;
}
function list() {
  if (collapsed && !mobile) {
    return '<nav class="rail">' + toolbar() + ib('agents', 'users', 'Agents') + '</nav>';
  }
  const w = section === 'work';
  const match = (id) => [name(id), people[id]?.[1], work[id]?.[1], ...(teams[id]?.[1] || []).map(name)].join(' ').toLowerCase().includes(query.toLowerCase());
  const agents = Object.keys(people).filter(match),
    groups = Object.keys(teams).filter(match);
  const result = w
    ? tree(Object.keys(work).filter(match))
    : (agents.length ? line('Agents', ib('new:agent', 'plus', 'New agent')) + agents.map((id) => navRow(id, people[id][1])).join('') : '') +
      (groups.length ? line('Teams', ib('new:team', 'plus', 'New team')) + groups.map((id) => navRow(id, teams[id][1].map(name).join(', '))).join('') : '');
  return `<nav>${toolbar()}<div class="tabs">${btn('tab:work', icon('folder', 16) + 'Workspaces', w ? 'active' : '')}${btn('tab:agents', icon('users', 16) + 'Agents' + (w && unread.size ? '<i class="dot"></i>' : ''), w ? '' : 'active')}</div><label class="search">${icon('search', 16)}<input id="filter" aria-label="Search ${w ? 'workspaces' : 'agents'}" placeholder="${w ? 'Search workspaces…' : 'Search agents and teams…'}" value="${esc(query)}">${query ? ib('clear', 'x', 'Clear search') : '<kbd>/</kbd>'}</label><div class="scroll">${result || '<p class="empty">No matches</p>'}</div>${mobile ? bar() : ''}</nav>`;
}
function source(id, kind) {
  return btn(
    'open:' + id,
    icon(kind === 'watch' ? 'radio' : work[id] ? 'folder-closed' : 'at-sign', 14) +
      `<span class="cut">${kind === 'watch' ? 'Watching · ' : ''}${esc(name(id))}${work[id] ? ' / ' + work[id][1] : ''}</span>` +
      icon('arrow-up-right', 14),
    'source',
  );
}
function msg([from, body, time, ref, kind], i) {
  const me = from === 'me',
    showAuthor = !me && from !== 'code' && from !== current;
  const by = showAuthor ? btn('open:' + from, avatar(from) + esc(name(from)) + icon('arrow-up-right', 13), 'source') : '';
  const link = ref && ref !== from ? source(ref, kind) : '';
  return `<article class="${me ? 'mine' : ''}">${me ? btn('message:' + i, icon('agent', 16), 'user', 'Message actions') : by}<div class="bubble">${link}<div class="text">${esc(body)}</div></div>${me ? '' : ib('message:' + i, 'ellipsis', 'Assistant message actions')}</article>`;
}
function bar() {
  const next = [...queue].find((id) => id !== current && !parked.has(id));
  return `<div class="rotation">${btn('live', icon('loader-circle') + '0', 'working', 'Live overview')}${btn('queue', next ? '<small>Next · 2m · Waiting</small><b class="cut">' + esc(summary(next)) + '</b>' : 'New…', 'peek', 'Work queue')}${btn('queue', icon('circle-check') + '0', 'done', 'Done sessions')}</div>`;
}
function queueRows() {
  return [...queue]
    .map((id) =>
      btn(
        'open:' + id,
        avatar(id) +
          '<span class="grow"><b>' +
          esc(summary(id)) +
          '</b><small>' +
          (parked.has(id) ? 'Parked' : id === current ? 'Current' : 'Waiting') +
          '</small></span>' +
          icon('chevron-right', 15),
        'relation',
      ),
    )
    .join('');
}
function chat() {
  const w = isWork(),
    team = teams[current],
    title = esc(summary(current)),
    label = w ? name(current) : team ? 'Teams' : 'Agents';
  const lock = ib('lock', locked.has(current) ? 'lock' : 'lock-open', locked.has(current) ? 'Unlock session' : 'Lock session');
  const head = mobile
    ? ib('list', 'arrow-left', 'Back to navigation') +
      btn(
        'info',
        '<b class="cut">' + title + '</b><small>' + avatar(current) + esc(w ? label : team ? team[1].length + ' members' : people[current][1]) + '</small>',
        'mobile-name',
      ) +
      '<div class="push"></div><span class="usage">10% &nbsp; 0.08¢</span>'
    : btn('tab:' + (w ? 'work' : 'agents'), esc(label), 'crumb') +
      '<span class="slash">/</span>' +
      btn('info', title, 'title') +
      '<div class="locks">' +
      lock +
      ib('park', 'clock-3', parked.has(current) ? 'Unpark' : 'Park') +
      ib('parkmenu', 'chevron-down', 'Parking options') +
      '</div><div class="push"></div><strong class="cost">0.08¢</strong>';
  const recipient = target ? name(target) : w ? 'the agent' : name(current);
  const action = w || team ? 'call' : 'attach',
    actionName = w ? 'Call in an agent' : team ? 'Mention a member' : 'Mention a workspace';
  const recipientChip =
    target || context
      ? `<div class="context">${avatar(target || context)}${target ? '@' : ''}${esc(name(target || context))}${ib(target ? 'untarget' : 'uncontext', 'x', 'Remove')}</div>`
      : '';
  const compose = `<form id="compose">${recipientChip}<textarea name="draft" aria-label="Message" rows="2" placeholder="Message ${esc(recipient)}…">${esc(drafts[current] || '')}</textarea><div class="tools">${mobile ? '' : ib('plus', 'plus', 'Add')}${ib(action, 'at-sign', actionName)}${mobile ? '' : btn('model', 'GPT-5.5 ' + icon('chevron-down', 14), 'model') + btn('effort', 'High ' + icon('chevron-down', 14), 'model') + '<div class="push"></div><i class="ring"></i>' + ib('phone', 'mic', 'Voice input')}<div class="send"><button title="Send" aria-label="Send" ${drafts[current]?.trim() ? '' : 'disabled'}>${mobile ? icon('send', 19) : 'Send'}</button>${mobile ? '' : ib('delivery', 'chevron-down', 'Message delivery options')}</div></div></form>`;
  return `<main><header>${head}${w ? btn('info', icon('git-branch', 15) + (mobile ? '' : 'main') + '<span class="count">0</span>', 'quiet') : btn('shared', icon('users', 15) + (mobile ? '' : 'Shared'), 'quiet', 'Shared conversation')}${ib('info', 'ellipsis', 'Session actions')}</header>
 <section id="history"><div class="column">${logs[current].map(msg).join('') || '<p class="empty">' + title + '</p>'}<small class="when">${logs[current].at(-1)?.[2] || ''}</small></div></section>
 <footer>${mobile ? '<div class="float">' + lock + '</div>' + bar() + '<div class="mobile-input">' + btn('plus', '/', 'commands') + compose + '</div>' : '<div class="column">' + (queueOpen ? '<div class="queue">' + line('Work queue', ib('queue', 'minus', 'Minimize work queue')) + queueRows() + '</div>' : btn('queue', icon('list-todo', 16) + 'Work queue', 'quiet queue-trigger')) + compose + '</div>'}</footer></main>`;
}
function relation(id, sub, action, watched = false) {
  return btn(
    action,
    `${avatar(id)}<span class="grow"><b>${esc(name(id))}</b>${sub ? `<small class="cut">${esc(sub)}</small>` : ''}</span>${watched ? icon('radio', 16) : ''}${icon('chevron-right', 15)}`,
    'relation',
  );
}
function profile() {
  const id = infoId,
    w = work[id],
    team = teams[id],
    groups = Object.keys(teams).filter((k) => teams[k][1].includes(id));
  const connections = links.filter((l) => l[w ? 1 : 0] === id);
  return sheet(
    name(id),
    `
 ${people[id] ? '<p>' + esc(people[id][2]) + '</p>' : ''}
 ${id !== current || screen === 'list' ? relation(id, w ? w[1] : 'Open conversation', 'open:' + id) : ''}
 ${w && id === current ? btn('call', icon('at-sign') + 'Call in an agent', 'relation') : ''}
 ${team ? line('Members', ib('edit', 'pencil', 'Edit members')) + team[1].map((k) => relation(k, people[k][1], 'open:' + k)).join('') : ''}
 ${line(w ? 'Linked agents & teams' : 'Linked workspaces', ib('link', 'plus', w ? 'Link an agent or team' : 'Link workspace'))}
 ${connections.map(([a, b, role, watch]) => relation(w ? a : b, role, 'relation:' + a + ':' + b, !!watch)).join('') || btn('link', icon('plus') + 'Add a link', 'quiet')}
 ${!w && !team ? line('Teams', ib('join', 'plus', 'Join a team')) + groups.map((k) => relation(k, teams[k][1].length + ' members', 'open:' + k)).join('') : ''}
 ${id === current ? line('Session') + btn('park', icon('clock-3') + (parked.has(id) ? 'Unpark' : 'Park'), 'relation') + btn('dismiss', icon('x') + 'Close session', 'relation') : ''}`,
  );
}
function sheet(title, body, submit = '') {
  return `<div id="shade"><form id="sheet"><header><b>${esc(title)}</b>${ib('close', 'x', 'Close')}</header><section>${body}</section>${submit ? `<div class="endrow"><button class="primary">${submit}</button></div>` : ''}</form></div>`;
}
function picker(ids, action, desc = (id) => people[id]?.[1] || teams[id]?.[1].map(name).join(', '), many = false) {
  return ids
    .map((id) =>
      btn(
        action + ':' + id,
        `${avatar(id)}<span class="grow"><b>${esc(name(id))}</b><small class="cut">${esc(desc(id) || '')}</small></span>${many ? `<span class="tick ${selected.includes(id) ? 'on' : ''}">${selected.includes(id) ? icon('check', 15) : ''}</span>` : icon('chevron-right')}`,
        'relation',
      ),
    )
    .join('');
}
const field = (label, key, value = '', placeholder = '') =>
  `<label>${label}<input name="${key}" required pattern=".*\\S.*" maxlength="55" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
const agentIds = () => Object.keys(people);
const choices = (title, items) => sheet(title, items.map(([k, label, ic]) => btn(k, icon(ic, 16) + label, 'relation')).join(''));
function dialog() {
  const team = teams[current];
  if (modal === 'info') {
    return profile();
  }
  if (modal === 'queue') {
    return sheet('Work queue', queueRows() || '<p>No open sessions</p>');
  }
  if (modal === 'create' || modal === 'launcher') {
    return sheet(
      modal === 'create' ? 'New' : 'Open',
      btn('new:agent', avatar('iris') + 'New agent', 'relation') +
        btn('new:team', avatar('core') + 'New team', 'relation') +
        line('Workspaces') +
        picker(Object.keys(work), 'open', summary) +
        line('Agents & teams') +
        picker([...agentIds(), ...Object.keys(teams)], 'open'),
    );
  }
  if (modal === 'plus') {
    return choices('Message', [
      [team || isWork() ? 'call' : 'attach', isWork() ? 'Call in an agent' : team ? 'Mention a member' : 'Mention a workspace', 'at-sign'],
      ['info', 'Session actions', 'ellipsis'],
    ]);
  }
  if (modal === 'parkmenu') {
    return choices('Park', [
      ['park', 'For 1 hour', 'clock-3'],
      ['park', 'Until I unpark', 'pause'],
    ]);
  }
  if (modal === 'message') {
    return choices('Message', [
      ['quote', 'Add to reply', 'corner-down-right'],
      [isWork() ? 'call' : 'attach', isWork() ? 'Call in an agent' : 'Mention a workspace', 'at-sign'],
    ]);
  }
  if (modal === 'more') {
    return choices('Workspaces', [
      ['expand', 'Toggle all', 'chevrons-down-up'],
      ['tab:agents', 'Agents', 'users'],
    ]);
  }
  if (modal === 'live') {
    return sheet('Live overview', '<p>No sessions are working.</p>' + queueRows());
  }
  if (modal === 'settings') {
    return choices('Settings', [
      ['tab:agents', 'Agents', 'users'],
      ['tab:work', 'Workspaces', 'folder'],
    ]);
  }
  if (modal === 'phone') {
    return sheet('Voice', '<p>Voice is unavailable.</p>');
  }
  if (modal === 'model' || modal === 'effort' || modal === 'delivery') {
    return sheet(
      modal === 'model' ? 'Model' : modal === 'effort' ? 'Thinking level' : 'Message delivery',
      btn('close', icon('check') + (modal === 'model' ? 'GPT-5.5' : modal === 'effort' ? 'High' : 'Steer'), 'relation'),
    );
  }
  if (modal === 'shared') {
    return sheet(
      'Shared conversation',
      `<p>Anyone with access to ${esc(name(current))} can read this conversation, including messages sent from workspaces.</p>${team ? '<p>Post to the room or @mention a member to ask for a reply.</p>' : ''}`,
    );
  }
  if (modal === 'call') {
    if (team) {
      return sheet('Who should reply?', picker(team[1], 'ask'));
    }
    const linked = links.filter((l) => l[1] === current),
      other = agentIds().filter((id) => !pair(id, current));
    return sheet(
      'Call in',
      `${
        linked.length
          ? line('Linked to ' + esc(name(current))) +
            picker(
              linked.map((l) => l[0]),
              'ask',
              (id) => pair(id, current)[2],
            )
          : ''
      }${other.length ? line('Other agents') + picker(other, 'ask') : ''}`,
    );
  }
  if (modal === 'route') {
    return sheet('Ask in ' + name(room), line('Who should reply?') + (picker(teams[room][1], 'ask') || '<p>Add a member to this team first.</p>'));
  }
  if (modal === 'request') {
    return sheet(
      'Ask ' + name(subject),
      `<div class="row">${avatar(subject)}<b>${esc(name(subject))}</b>${room ? '<small>in ' + esc(name(room)) + '</small>' : ''}</div><label>Question<textarea name="question" rows="3" required>${esc(drafts[current] || '')}</textarea></label><label>Include<select name="include"><option>Last message</option><option>My question only</option></select></label><blockquote>${esc(logs[current].at(-1)[1])}</blockquote><p>Your question and the selected context go to ${esc(name(room || subject))}’s shared conversation. The reply also appears here.</p>`,
      'Send question',
    );
  }
  if (modal === 'attach' || modal === 'link') {
    const linkingWork = modal === 'link' && work[infoId];
    const ids = (linkingWork ? [...agentIds(), ...Object.keys(teams)] : Object.keys(work)).filter(
      (id) => modal === 'attach' || !(linkingWork ? pair(id, infoId) : pair(infoId, id)),
    );
    return sheet(
      modal === 'attach' ? 'Mention a workspace' : linkingWork ? 'Link an agent or team' : 'Link a workspace',
      picker(ids, modal === 'attach' ? 'context' : 'makeLink', (id) => (work[id] ? work[id][1] : people[id]?.[1] || 'Team')) || '<p>All linked.</p>',
    );
  }
  if (modal === 'relation') {
    const [a, w] = linkKey.split(':'),
      l = pair(a, w);
    const other = work[infoId] ? a : w;
    return sheet(
      name(a) + ' · ' + name(w),
      `${relation(other, work[infoId] ? people[a]?.[1] || 'Team' : work[w][1], 'open:' + other)}${field('Role in ' + name(w), 'role', l?.[2] || '', 'e.g. Accessibility reviews')}${teams[a] ? '' : `<label>Watch<select name="watch">${['', 'CI fails on main', 'A pull request opens', 'A release is tagged'].map((v) => `<option value="${v}" ${v === l?.[3] ? 'selected' : ''}>${v || 'Off'}</option>`).join('')}</select></label><p id="rule"></p>`}${l ? btn('unlink', 'Remove link', 'quiet danger') : ''}`,
      l ? 'Save' : 'Link',
    );
  }
  if (modal === 'agent') {
    return sheet(
      'New agent',
      field('Name', 'name', '', 'e.g. Ada') +
        field('Role', 'role', '', 'e.g. Security engineer') +
        '<label>Instructions<textarea required name="bio" rows="3" placeholder="What should this agent do?"></textarea></label>',
      'Create agent',
    );
  }
  if (modal === 'team' || modal === 'edit') {
    return sheet(
      modal === 'edit' ? 'Edit team' : 'New team',
      field('Team name', 'name', modal === 'edit' ? name(infoId) : '', 'e.g. Mobile') + line('Members') + picker(agentIds(), 'toggle', undefined, true),
      modal === 'edit' ? 'Save' : 'Create team',
    );
  }
  if (modal === 'join') {
    return sheet('Teams for ' + name(infoId), picker(Object.keys(teams), 'toggle', undefined, true), 'Save');
  }
  return '';
}
function fit() {
  const sw = innerWidth,
    sh = innerHeight - 46;
  const width = mobile ? Math.min(406, sw) : Math.max(1080, sw),
    height = mobile ? Math.min(850, sh) : Math.max(700, sh);
  const scale = zoom ? 1 : Math.min(sw / width, sh / height, 1);
  $('#frame').style.cssText = `width:${width * scale}px;height:${height * scale}px`;
  $('#app').style.cssText = `width:${width}px;height:${height}px;transform:scale(${scale})`;
}
function preview() {
  $('#preview').innerHTML =
    btn('desktop', icon('monitor', 15) + 'Desktop', mobile ? '' : 'active') +
    btn('mobile', icon('smartphone', 15) + 'Mobile', mobile ? 'active' : '') +
    ib('zoom', zoom ? 'zoom-out' : 'zoom-in', zoom ? 'Fit' : 'Actual size') +
    ib('reset', 'rotate-ccw', 'Reset');
  fit();
}
function rule() {
  if ($('#rule')) {
    $('#rule').textContent = $('[name=watch]').value
      ? 'Each match asks ' + name(linkKey.split(':')[0]) + ' to review the event and post in their shared conversation. This uses model credits.'
      : 'Suggests this agent when you call someone in. No automatic messages.';
  }
}
let visibleConversation;
function draw() {
  const history = $('#history');
  const key = current + ':' + logs[current].length;
  const position = key === visibleConversation ? history?.scrollTop : undefined;
  const navScroll = $('nav .scroll')?.scrollTop;
  visibleConversation = key;
  $('#app').className = mobile ? 'mobile' : '';
  $('#app').innerHTML = (!mobile || screen === 'list' ? list() : '') + (!mobile || screen === 'chat' ? chat() : '') + dialog();
  if ($('#history')) {
    $('#history').scrollTop = position ?? $('#history').scrollHeight;
  }
  if (navScroll && $('nav .scroll')) {
    $('nav .scroll').scrollTop = navScroll;
  }
  rule();
  if (modal) {
    for (const el of document.querySelectorAll('#app > :not(#shade)')) {
      el.inert = true;
    }
    $('#sheet button')?.focus({ preventScroll: true });
  }
}
function open(id) {
  current = id;
  section = work[id] ? 'work' : 'agents';
  queue.add(id);
  if (work[id]) {
    expanded.add(id);
  }
  unread.delete(id);
  query = modal = context = target = '';
  screen = 'chat';
}
function post(body, recipient, include, via = '') {
  const own = ['me', body, 'Now', via || recipient || context];
  logs[current].push(own);
  if (recipient) {
    const ref = current,
      quote = include ? '\n\n“' + include + '”' : '';
    const destination = via || recipient;
    logs[destination].push(['me', (via ? '@' + name(recipient) + ' ' : '') + body + quote, 'Now', ref]);
    const reply =
      recipient === 'iris' && ref === 'pimote'
        ? 'Keep the timer. At 360 px, swap the waveform for the text field when the keyboard opens.'
        : 'I’ll take a look at ' + name(ref) + ' and follow up here.';
    logs[ref].push([recipient, reply, 'Now', via || recipient]);
    logs[destination].push([recipient, reply, 'Now', ref]);
  }
  drafts[current] = target = context = modal = '';
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-go]');
  if (!el && e.target.id !== 'shade') {
    return;
  }
  const [go, id, w] = (el?.dataset.go || 'close').split(':');
  if (go === 'reset') {
    return location.reload();
  }
  if (go === 'zoom') {
    zoom = !zoom;
    preview();
    return;
  }
  if (go === 'desktop' || go === 'mobile') {
    mobile = go === 'mobile';
    zoom = false;
    preview();
  }
  if (go === 'open') {
    open(id);
  }
  if (go === 'tab' || go === 'agents') {
    section = id || 'agents';
    collapsed = false;
    query = modal = '';
    if (mobile) {
      screen = 'list';
    }
  }
  if (go === 'info') {
    infoId = id || current;
    modal = 'info';
  }
  if (go === 'branch') {
    if (expanded.has(id)) {
      expanded.delete(id);
    } else {
      expanded.add(id);
    }
  }
  if (go === 'filter') {
    filter = id;
  }
  if (go === 'collapse') {
    collapsed = !collapsed;
  }
  if (go === 'expand') {
    modal = '';
    if (expanded.size) {
      expanded.clear();
    } else {
      for (const key of Object.keys(work)) {
        expanded.add(key);
      }
    }
  }
  if (go === 'queue') {
    if (mobile) {
      modal = 'queue';
    } else {
      queueOpen = !queueOpen;
    }
  }
  if (go === 'dismiss') {
    queue.delete(current);
    const next = [...queue][0];
    open(next || 'manager');
    if (mobile) {
      screen = 'list';
    }
  }
  if (go === 'lock' || go === 'park') {
    const collection = go === 'lock' ? locked : parked;
    if (collection.has(current)) {
      collection.delete(current);
    } else {
      collection.add(current);
    }
    modal = '';
  }
  if (go === 'message') {
    messageIndex = Number(id);
  }
  if (go === 'quote') {
    drafts[current] = '> ' + logs[current][messageIndex][1] + '\n\n' + (drafts[current] || '');
    modal = '';
  }
  if (['create', 'plus', 'parkmenu', 'message', 'more', 'live', 'settings', 'phone', 'model', 'effort', 'delivery'].includes(go)) {
    modal = go;
  }
  if (go === 'list') {
    screen = 'list';
  }
  if (go === 'back') {
    screen = 'chat';
  }
  if (go === 'clear') {
    query = '';
  }
  if (go === 'close') {
    modal = '';
  }
  if (['link', 'call', 'attach', 'shared'].includes(go)) {
    modal = go;
  }
  if (go === 'new') {
    modal = id;
    selected = [];
  }
  if (go === 'edit') {
    modal = go;
    selected = [...teams[infoId][1]];
  }
  if (go === 'join') {
    modal = go;
    selected = Object.keys(teams).filter((k) => teams[k][1].includes(infoId));
  }
  if (go === 'toggle') {
    selected = selected.includes(id) ? selected.filter((i) => i !== id) : [...selected, id];
    const tick = el.querySelector('.tick');
    tick.classList.toggle('on');
    tick.innerHTML = selected.includes(id) ? icon('check', 15) : '';
    return;
  }
  if (go === 'makeLink' || go === 'relation') {
    linkKey = w ? `${id}:${w}` : work[infoId] ? `${id}:${infoId}` : `${infoId}:${id}`;
    modal = 'relation';
  }
  if (go === 'unlink') {
    links.splice(links.indexOf(pair(...linkKey.split(':'))), 1);
    modal = '';
  }
  if (go === 'context') {
    context = id;
    modal = '';
  }
  if (go === 'uncontext') {
    context = '';
  }
  if (go === 'untarget') {
    target = '';
  }
  if (go === 'call') {
    room = '';
  }
  if (go === 'ask') {
    if (teams[id]) {
      room = id;
      modal = 'route';
    } else if (isWork()) {
      subject = id;
      modal = 'request';
    } else {
      target = id;
      modal = '';
    }
  }
  draw();
  if (go === 'ask' && modal !== 'route') {
    $(isWork() ? '[name=question]' : '[name=draft]').focus();
  }
  if (go === 'context') {
    $('[name=draft]').focus();
  }
});
document.addEventListener('input', (e) => {
  const el = e.target;
  if (el.id === 'filter') {
    query = el.value;
    const pos = el.selectionStart;
    $('nav').outerHTML = list();
    $('#filter').focus();
    $('#filter').setSelectionRange(pos, pos);
  }
  if (el.name === 'watch') {
    rule();
  }
  if (el.name === 'include') {
    $('blockquote').hidden = el.selectedIndex === 1;
  }
  if (el.name === 'draft') {
    drafts[current] = el.value;
    $('.send button').disabled = !el.value.trim();
    if ((isWork() || teams[current]) && el.value === '@') {
      drafts[current] = '';
      room = '';
      modal = 'call';
      draw();
    }
  }
});
document.addEventListener('keydown', (e) => {
  if (!modal && e.key === '/' && (e.ctrlKey || e.metaKey || !e.target.matches('textarea,input'))) {
    e.preventDefault();
    query = '';
    collapsed = false;
    if (mobile) {
      screen = 'list';
    }
    draw();
    $('#filter').focus();
    return;
  }
  if (!modal && (e.ctrlKey || e.metaKey) && e.key === 'k') {
    e.preventDefault();
    modal = 'launcher';
    draw();
    return;
  }
  if (!modal && ['ArrowUp', 'ArrowDown'].includes(e.key) && e.target.closest('nav')) {
    const rows = [...document.querySelectorAll('nav .entry-main,nav .session')];
    if (rows.length) {
      e.preventDefault();
      const i = rows.indexOf(e.target);
      rows[(i + (e.key === 'ArrowUp' ? -1 : 1) + rows.length) % rows.length].focus();
    }
    return;
  }
  if (e.target.id === 'filter' && e.key === 'Enter') {
    document.querySelector('.entry-main')?.click();
    return;
  }
  if (e.key === 'Escape') {
    if (!modal) {
      query = '';
    }
    modal = '';
    draw();
  }
  if (e.key === 'Enter' && !e.shiftKey && e.target.name === 'draft' && !e.isComposing) {
    e.preventDefault();
    $('#compose').requestSubmit();
  }
});
document.addEventListener('submit', (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  if (e.target.id === 'compose') {
    if (!f.draft.trim()) {
      return;
    }
    post(f.draft.trim(), target);
  }
  if (modal === 'request') {
    if (!f.question.trim()) {
      return;
    }
    post(f.question.trim(), subject, f.include === 'Last message' ? logs[current].at(-1)[1] : '', room);
  }
  if (modal === 'relation') {
    const [a, w] = linkKey.split(':'),
      l = pair(a, w);
    if (l) {
      l.splice(2, 2, f.role, f.watch || '');
    } else {
      links.push([a, w, f.role, f.watch || '']);
    }
  }
  if (modal === 'join') {
    for (const [k, t] of Object.entries(teams)) {
      t[1] = t[1].filter((v) => v !== infoId);
      if (selected.includes(k)) {
        t[1].push(infoId);
      }
    }
  }
  if (modal === 'edit') {
    teams[infoId] = [f.name, selected];
  }
  if (modal === 'agent' || modal === 'team') {
    const id = 'new' + Object.keys(logs).length;
    if (modal === 'agent') {
      people[id] = [f.name, f.role, f.bio];
    } else {
      teams[id] = [f.name, selected];
    }
    logs[id] = [];
    open(id);
  }
  modal = '';
  draw();
});
window.addEventListener('resize', fit);
preview();
draw();
