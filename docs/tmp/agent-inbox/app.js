const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const icon = (name, size = 17) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${window.inboxIcons[name]}</svg>`;
const btn = (action, body, cls = '', label = '') =>
  `<button type="button" data-go="${action}" class="${cls}" ${label ? `aria-label="${esc(label)}" title="${esc(label)}"` : ''}>${body}</button>`;
const ib = (action, ic, label) => btn(action, icon(ic, 18), 'ib', label);
const portraits = [
  ['#d2aaff', 'M2 7V3H4V4H5V5H9V4H10V3H12V7H13V11H11V12H3V11H1V7Z', 'M3 8H5V9H3ZM9 8H11V9H9Z'],
  ['#ffb880', 'M6 1H8V3H7V4H11V5H12V7H13V10H12V11H10V12H4V11H2V10H1V7H2V5H3V4H6Z', 'M3 6H11V10H3Z'],
  ['#78dbc5', 'M1 5H2V3H5V5H9V3H12V5H13V10H12V11H10V12H4V11H2V10H1Z', 'M2 5H5V7H2ZM9 5H12V7H9Z'],
  ['#96bbff', 'M1 6H2V5H3V4H5V3H9V4H11V5H12V6H13V12H11V11H10V12H8V11H6V12H4V11H3V12H1Z', 'M3 7H5V9H3ZM9 7H11V9H9Z'],
  ['#f7d477', 'M3 2H5V4H9V2H11V5H12V6H13V10H11V11H10V12H4V11H3V10H1V6H2V5H3Z', 'M2 7H6V9H2ZM8 7H12V9H8Z'],
  ['#fa94b0', 'M2 2H4V3H5V5H9V3H10V2H12V6H13V10H11V11H9V12H5V11H3V10H1V6H2Z', 'M3 7H5V8H3ZM9 7H11V8H9Z'],
];
const people = {
  iris: ['Iris', 'Product designer', 0, 'I work on interaction design and accessibility, especially on small screens.'],
  manager: ['Manager', 'Coordination', 1, 'I find workspaces, start tasks and keep track of what’s open.'],
  sage: ['Sage', 'Product lead', 2, 'I turn user feedback into product decisions and keep the roadmap current.'],
  atlas: ['Atlas', 'Systems architect', 3, 'I look after service boundaries, reliability and data ownership.'],
  pip: ['Pip', 'Release engineer', 4, 'I track builds, release notes and rollouts.'],
  june: ['June', 'Researcher', 5, 'I collect feedback and test early ideas with users.'],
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
    ['iris', 'Yes. Collapse the waveform first. The timer and hang-up button stay put, so you can end a call without closing the keyboard.', '10:38', null, 'mock'],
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
function avatar(id, size = 38) {
  if (!people[id]) {
    return `<span class="av other" style="--sz:${size}px">${icon(teams[id] ? 'users' : id === 'code' ? 'git-branch' : 'folder-closed', size * 0.52)}</span>`;
  }
  const [color, body, mask] = portraits[people[id][2]];
  const y = id === 'sage' ? 5 : 7;
  return `<span class="av" style="--c:${color};--sz:${size}px"><svg viewBox="-2 -2 18 18" shape-rendering="crispEdges"><path fill="currentColor" d="${body}"/><path fill="#1a1c2b" d="${mask}" opacity=".25"/><path fill="#1a1c2b" d="M4 ${y}h1v2H4zM9 ${y}h1v2H9zM6 9h2v1H6z"/><path fill="#fff" opacity=".65" d="M3 6h1V5H3zM4 5h1V4H4z"/></svg></span>`;
}
let room = '';
let mobile = innerWidth < 700,
  zoom = false,
  current = 'iris',
  agent = 'iris',
  workspace = 'pimote',
  screen = mobile ? 'list' : 'chat',
  detail = true,
  modal = '',
  query = '',
  target = '',
  subject = '',
  linkKey = '',
  selected = [],
  context = '';
const drafts = {},
  unread = new Set(['sage', 'pip']);
const isWork = () => !!work[current];
const pair = (a, w) => links.find((l) => l[0] === a && l[1] === w);
const rows = (ids) =>
  ids
    .map((id) => {
      const last = logs[id].at(-1);
      const caption = work[id] ? work[id][1] : teams[id] ? teams[id][1].map(name).join(', ') : last?.[1] || people[id][1];
      return btn(
        'open:' + id,
        `${avatar(id, 40)}<span class="grow"><span class="row"><b>${esc(name(id))}</b>${unread.has(id) ? '<i class="dot"></i>' : ''}${work[id] || teams[id] ? '' : `<small>${last?.[2] || ''}</small>`}</span><span class="cut">${esc(caption)}</span></span>`,
        'contact ' + (id === current && (!mobile || screen !== 'list') ? 'chosen ' : '') + (unread.has(id) ? 'unread' : ''),
      );
    })
    .join('');
const line = (title, action = '') => `<div class="line">${title}${action}</div>`;
function list() {
  const w = isWork();
  const match = (id) => [name(id), people[id]?.[1], work[id]?.[1], ...(teams[id]?.[1] || []).map(name)].join(' ').toLowerCase().includes(query.toLowerCase());
  const agents = Object.keys(people).filter(match),
    groups = Object.keys(teams).filter(match);
  const result = w
    ? rows(Object.keys(work).filter(match))
    : (agents.length ? line('Agents', ib('new:agent', 'plus', 'New agent')) + rows(agents) : '') +
      (groups.length ? line('Teams', ib('new:team', 'plus', 'New team')) + rows(groups) : '');
  return `<nav><div class="brand"><img src="pimote.png" width="27" height="27" alt="">Pimote</div><div class="tabs">${btn('tab:agents', icon('messages-square') + 'Agents' + (w && unread.size ? '<i class="dot"></i>' : ''), w ? '' : 'active')}${btn('tab:work', icon('folder-closed') + 'Workspaces', w ? 'active' : '')}</div><label class="search">${icon('search')}<input id="filter" placeholder="${w ? 'Find a workspace' : 'Find an agent or team'}" value="${esc(query)}">${query ? ib('clear', 'x', 'Clear search') : ''}</label><div class="scroll">${result || '<p class="muted">No matches</p>'}</div></nav>`;
}
function mock() {
  return `<div class="spec">${['On a call', 'Typing'].map((v, i) => `<div><small>${v}</small><div class="callbar">${i ? '<span class="cursor">Reply…</span>' : ''}${icon('mic', 16)}<strong>02:41</strong>${i ? '' : `<div class="wave">${Array.from({ length: 38 }, (_, j) => `<i style="height:${3 + Math.round(16 * Math.cos(j / 6) ** 2 * Math.sin(j * 8) ** 2)}px"></i>`).join('')}</div>`}<span class="end">${icon('phone', 15)}</span></div></div>`).join('')}</div>`;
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
function msg([from, body, time, ref, kind]) {
  const me = from === 'me';
  const author = esc(name(from));
  return `<article class="${me ? 'mine' : ''}">${me ? '' : avatar(from, 32)}<div class="bubble">${me ? '' : `<div class="by">${from === ref ? btn('open:' + ref, author + icon('arrow-up-right', 13), 'author') : author}<small>${time}</small></div>`}${ref && ref !== from ? source(ref, kind) : ''}<div class="text">${esc(body)}</div>${kind === 'mock' ? mock() : ''}${me ? `<small>${time}</small>` : ''}</div></article>`;
}
function chat() {
  const w = isWork(),
    team = teams[current];
  const title = w ? work[current][1] : name(current);
  const subtitle = w ? name(current) + ' / main' : team ? team[1].length + ' members' : people[current][1];
  const sendTo = target ? name(target) : w ? 'coding session' : name(current);
  return `<main><header>${mobile ? ib('list', 'chevron-left', 'Back') : ''}${btn('info', avatar(current, 36) + `<span class="grow"><b>${esc(title)}</b><small class="cut">${esc(subtitle)}</small></span>`, 'identity')}<div class="push"></div>${w ? '' : btn('shared', icon('users', 15) + 'Shared', 'quiet')}${ib('info', detail && !mobile ? 'panel-right-close' : 'panel-right', 'Details')}</header>
    <section id="history"><div class="column"><div class="day">${logs[current][0]?.[2] === 'Yesterday' ? 'Yesterday' : 'Today'}</div>${logs[current].map(msg).join('') || `<div class="empty">${avatar(current, 76)}<b>${esc(name(current))}</b></div>`}</div></section>
    <footer><div class="column"><form id="compose">${target ? `<div class="context">${avatar(target, 24)}<b>@${esc(name(target))}</b> ${ib('untarget', 'x', 'Remove recipient')}</div>` : ''}${context ? `<div class="context">${icon('folder-closed')}${esc(name(context))}${ib('uncontext', 'x', 'Remove workspace')}</div>` : ''}<textarea rows="2" name="draft" aria-label="Message" placeholder="Message ${esc(sendTo)}…">${esc(drafts[current] || '')}</textarea><div class="row">${w || team ? btn('call', icon('at-sign', 16) + (team ? 'Mention' : 'Call in an agent'), 'quiet') : btn('attach', icon('plus', 16) + 'Workspace', 'quiet')}${target ? `<small class="scope">${w ? 'Shared with ' + esc(name(target)) : 'Only ' + esc(name(target)) + ' replies'}</small>` : ''}<div class="push"></div><button class="send" title="Send" aria-label="Send">${icon('arrow-up', 20)}</button></div></form></div></footer></main>`;
}
function relation(id, sub, action, watched = false) {
  return btn(
    action,
    `${avatar(id, 30)}<span class="grow"><b>${esc(name(id))}</b>${sub ? `<small class="cut">${esc(sub)}</small>` : ''}</span>${watched ? icon('radio', 16) : ''}${icon('chevron-right', 15)}`,
    'relation',
  );
}
function profile() {
  const w = isWork(),
    team = teams[current];
  const connections = links.filter((l) => l[w ? 1 : 0] === current);
  const groups = Object.keys(teams).filter((k) => teams[k][1].includes(current));
  return `<aside>${mobile ? `<header>${ib('back', 'chevron-left', 'Back')}Details</header>` : ''}<div class="scroll">
  <div class="portrait">${avatar(current, 76)}<h2>${esc(name(current))}</h2>${people[current] ? `<p>${esc(people[current][3])}</p>` : w ? '<small>Workspace</small>' : `<small>${team[1].length} members</small>`}</div>
  ${team ? line('Members', ib('edit', 'pencil', 'Edit members')) + team[1].map((id) => relation(id, people[id][1], 'open:' + id)).join('') : ''}
  ${line(w ? 'Linked agents & teams' : 'Linked workspaces', ib('link', 'plus', w ? 'Link an agent or team' : 'Link workspace'))}
  ${connections.map(([a, b, role, watch]) => relation(w ? a : b, role, 'relation:' + a + ':' + b, !!watch)).join('') || btn('link', icon('plus') + 'Add a link', 'quiet')}
  ${!w && !team ? line('Teams', ib('join', 'plus', 'Join a team')) + (groups.map((id) => relation(id, teams[id][1].length + ' members', 'open:' + id)).join('') || btn('join', icon('plus') + 'Join a team', 'quiet')) : ''}
  </div></aside>`;
}
function sheet(title, body, submit = '') {
  return `<div id="shade"><form id="sheet"><header><b>${esc(title)}</b>${ib('close', 'x', 'Close')}</header><section>${body}</section>${submit ? `<div class="endrow"><button class="primary">${submit}</button></div>` : ''}</form></div>`;
}
function picker(ids, action, desc = (id) => people[id]?.[1] || teams[id]?.[1].map(name).join(', '), many = false) {
  return ids
    .map((id) =>
      btn(
        action + ':' + id,
        `${avatar(id, 34)}<span class="grow"><b>${esc(name(id))}</b><small class="cut">${esc(desc(id) || '')}</small></span>${many ? `<span class="tick ${selected.includes(id) ? 'on' : ''}">${selected.includes(id) ? icon('check', 15) : ''}</span>` : icon('chevron-right')}`,
        'relation',
      ),
    )
    .join('');
}
const field = (label, key, value = '', placeholder = '') =>
  `<label>${label}<input name="${key}" required pattern=".*\\S.*" maxlength="55" value="${esc(value)}" placeholder="${esc(placeholder)}"></label>`;
const agentIds = () => Object.keys(people);
function dialog() {
  const team = teams[current];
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
    const ids = (isWork() ? [...agentIds(), ...Object.keys(teams)] : Object.keys(work)).filter((id) => modal === 'attach' || !(isWork() ? pair(id, current) : pair(current, id)));
    return sheet(
      modal === 'attach' ? 'Mention a workspace' : isWork() ? 'Link an agent or team' : 'Link a workspace',
      picker(ids, modal === 'attach' ? 'context' : 'makeLink', (id) => (work[id] ? work[id][1] : people[id]?.[1] || 'Team')) || '<p>All linked.</p>',
    );
  }
  if (modal === 'relation') {
    const [a, w] = linkKey.split(':'),
      l = pair(a, w);
    const other = isWork() ? a : w;
    return sheet(
      name(a) + ' · ' + name(w),
      `${relation(other, isWork() ? people[a]?.[1] || 'Team' : work[w][1], 'open:' + other)}${field('Role in ' + name(w), 'role', l?.[2] || '', 'e.g. Accessibility reviews')}${teams[a] ? '' : `<label>Watch<select name="watch">${['', 'CI fails on main', 'A pull request opens', 'A release is tagged'].map((v) => `<option value="${v}" ${v === l?.[3] ? 'selected' : ''}>${v || 'Off'}</option>`).join('')}</select></label><p id="rule"></p>`}${l ? btn('unlink', 'Remove link', 'quiet danger') : ''}`,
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
      field('Team name', 'name', modal === 'edit' ? name(current) : '', 'e.g. Mobile') + line('Members') + picker(agentIds(), 'toggle', undefined, true),
      modal === 'edit' ? 'Save' : 'Create team',
    );
  }
  if (modal === 'join') {
    return sheet('Teams for ' + name(current), picker(Object.keys(teams), 'toggle', undefined, true), 'Save');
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
function draw() {
  $('#app').className = mobile ? 'mobile' : '';
  $('#app').innerHTML =
    (!mobile || screen === 'list' ? list() : '') +
    (!mobile || screen === 'chat' ? chat() : '') +
    ((!mobile && detail) || (mobile && screen === 'info') ? profile() : '') +
    dialog();
  if ($('#history')) {
    $('#history').scrollTop = $('#history').scrollHeight;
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
  if (work[id]) {
    workspace = id;
  } else {
    agent = id;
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
  if (go === 'tab') {
    open(id === 'work' ? workspace : agent);
    if (mobile) {
      screen = 'list';
    }
  }
  if (go === 'info') {
    if (mobile) {
      screen = 'info';
    } else {
      detail = !detail;
    }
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
    selected = [...teams[current][1]];
  }
  if (go === 'join') {
    modal = go;
    selected = Object.keys(teams).filter((k) => teams[k][1].includes(current));
  }
  if (go === 'toggle') {
    selected = selected.includes(id) ? selected.filter((i) => i !== id) : [...selected, id];
    const tick = el.querySelector('.tick');
    tick.classList.toggle('on');
    tick.innerHTML = selected.includes(id) ? icon('check', 15) : '';
    return;
  }
  if (go === 'makeLink' || go === 'relation') {
    linkKey = w ? `${id}:${w}` : isWork() ? `${id}:${current}` : `${current}:${id}`;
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
    if ((isWork() || teams[current]) && el.value === '@') {
      drafts[current] = '';
      room = '';
      modal = 'call';
      draw();
    }
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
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
      t[1] = t[1].filter((v) => v !== current);
      if (selected.includes(k)) {
        t[1].push(current);
      }
    }
  }
  if (modal === 'edit') {
    teams[current] = [f.name, selected];
  }
  if (modal === 'agent' || modal === 'team') {
    const id = 'new' + Object.keys(logs).length;
    if (modal === 'agent') {
      people[id] = [f.name, f.role, agentIds().length % portraits.length, f.bio];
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
