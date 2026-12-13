const $ = (selector) => document.querySelector(selector);
function icon(name) {
  const symbol = name === 'Done' ? 'done' : name;
  return `<svg class="i ${name}" aria-hidden="true" viewBox="0 0 24 24"><use href="./icons.svg#i-${symbol}"></use></svg>`;
}
function btn(action, label, cls = '', title = '') {
  return `<button type="button" class="${cls}" data-act="${action}" ${title ? `aria-label="${title}" title="${title}"` : ''}>${label}</button>`;
}
function glyph(action, name, title, cls = '') {
  return btn(action, icon(name), `glyph ${cls}`, title);
}
function escapeText(value) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}
const primaries = [
  { id: 'pi', name: 'Pimote', kind: 'repo', info: 'main · 2 changes', tags: ['client', 'server'], fav: true },
  { id: 'pl', name: 'Platform', kind: 'hub', info: '3 members', tags: ['infra'], fav: true },
  { id: 'ux', name: 'Designer', kind: 'persona', info: 'Product design & critique', tags: ['design'], fav: true },
  { id: 'pg', name: 'Pages', kind: 'repo', info: 'main · clean', tags: ['web'] },
  { id: 'st', name: 'Studio', kind: 'team', info: '2 members', tags: ['design'] },
  { id: 'old', name: 'Playground', kind: 'repo', info: 'main · clean', tags: [], archived: true },
];
const tasks = [
  { id: 'draft', owner: 'pi', name: 'Offline drafts', age: '2m' },
  { id: 'sync', owner: 'pl', name: 'Webhook delivery', age: '5m', shared: true },
  { id: 'retry', owner: 'pi', name: 'Sync after reconnect', age: '14m', base: 'draft' },
  { id: 'theme', owner: 'pg', name: 'Dark mode for docs', age: '1h', ready: true },
  { id: 'search', owner: 'pi', name: 'Faster file search', age: '2h', ready: true },
  { id: 'export', owner: 'pi', name: 'Export transcripts', age: '4d', archived: true },
];
const sessions = [
  ['review', 'Review retry policy', 'sync', 'Waiting', '18m', 'Should a failed webhook retry immediately, or wait for the next delivery window?'],
  ['drafts', 'Resolve draft conflicts', 'draft', 'Waiting', '7m', 'If both devices edited the draft, should we keep both copies?'],
  ['files', 'Profile the index', 'search', 'Done', '2h', 'The index now updates incrementally. The changes have landed.'],
  ['audit', 'Audit keyboard access', 'ux', 'Done', '12m', 'The audit is complete. I found two actions that need visible focus states.'],
  ['tests', 'Test flaky connections', 'retry', 'Working', '14m', 'Running the reconnect suite on a slow connection.'],
  ['cache', 'Persist local changes', 'draft', 'Working', '2m', 'Writing a recovery test for offline edits.'],
  ['latency', 'Compare timeouts', 'pl', 'Parked', '1h', 'I compared the timeout settings across both services.'],
  ['copy', 'Update onboarding', 'pg', 'Drafts', '3h', ''],
  ['plan', 'Map storage events', 'draft', 'Closed', '1d', 'Here are the storage events.'],
  ['colors', 'Adjust code contrast', 'theme', 'Closed', '1h', 'Checked the code samples in both themes.'],
  ['save', 'Add markdown download', 'export', 'Closed', '4d', 'Transcripts now export as Markdown.'],
  ['build', 'Review build times', 'pi', 'Closed', '2d', 'The client build takes 16 seconds.'],
  ['roadmap', 'Plan the week', 'manager', 'Closed', '3d', 'Two tasks are ready for cleanup.'],
].map(([id, name, where, state, age, message]) => ({ id, name, where, state, age, message }));
const getTask = (id) => tasks.find((t) => t.id === id);
const getPrimary = (id) => primaries.find((p) => p.id === id);
const getSession = (id) => sessions.find((s) => s.id === id);
const locationName = (id) => getTask(id)?.name ?? getPrimary(id)?.name ?? 'Manager';
const capable = (p) => ['repo', 'hub'].includes(p.kind) && !p.archived;
const ownerPath = (p) => `~/repos/${['persona', 'team'].includes(p.kind) ? 'people/' : ''}${p.name.toLowerCase()}`;
const historyFor = (id) => sessions.filter((s) => s.where === id);
const forOwner = (id) => tasks.filter((t) => t.owner === id && !t.archived);
const phases = ['Waiting', 'Done', 'Working', 'Parked', 'Drafts'];
const group = (state) => sessions.filter((s) => s.state === state);
const next = () => group('Waiting').find((s) => s.id !== current) ?? group('Done').find((s) => s.id !== current);
let tab = 'Active',
  owner = '',
  expanded = '',
  current = '',
  folders = false,
  archives = false,
  allRows = false,
  locked = false,
  scroll = 0,
  auto = true;
let managerDraft = '',
  search = '',
  mode = '',
  highlight = 0,
  stack = [],
  activeDialog = '',
  toastTimer;
const apps = ['Build monitor', 'Design library', 'Release notes'];
const count = (n) => `<span class="count">${n}</span>`;
function notice(text) {
  clearTimeout(toastTimer);
  $('#toast').textContent = text;
  toastTimer = setTimeout(() => ($('#toast').textContent = ''), 3100);
}
const sampleUsage = {
  review: ['GPT-5.4', '34%', '$1.22'],
  drafts: ['Sonnet 4.6', '18%', '42.5¢'],
  files: ['GPT-5.4', '56%', '$2.10'],
  audit: ['Sonnet 4.6', '24%', '61.0¢'],
  tests: ['GPT-5.4', '41%', '$1.08'],
  cache: ['Sonnet 4.6', '12%', '19.4¢'],
  latency: ['GPT-5.4', '29%', '72.0¢'],
};
function queueRow(s, railView) {
  const workspace = getPrimary(getTask(s.where)?.owner ?? s.where);
  const [model, context, cost] = sampleUsage[s.id] ?? ['GPT-5.4', '', ''];
  const usage = railView ? `<span class="usage"><span>${model}</span><span>${context}</span><span>${cost}</span></span>` : '';
  const face = `<span class="face">${railView ? icon(workspace?.kind ?? 'persona') : ''}<span class="grow"><b>${s.name}</b><small>${s.state === 'Parked' ? 'Until I unpark' : locationName(s.where)}</small></span>${s.locked ? icon('lock') : ''}<time>${s.age}</time></span>${usage}`;
  return `<div class="qrow ${s.id === current ? 'selected' : ''}">${btn('open:' + s.id, face, 'go', s.name)}${glyph('rotation:' + s.id, 'more', 'Options for ' + s.name)}</div>`;
}
function queue(groups = phases) {
  const railView = groups === phases;
  return (
    groups
      .map((phase) => {
        const rows = group(phase);
        if (!rows.length && (railView || phase === 'Drafts')) {
          return '';
        }
        const hint = phase === 'Waiting' && rows.length > 1 ? '<small>Oldest first</small>' : '';
        return `<section class="phase ${phase}"><div class="line">${icon(phase)}<b>${phase}</b>${count(rows.length)}${hint}</div>${rows.map((s) => queueRow(s, railView)).join('')}</section>`;
      })
      .join('') || '<p>No open sessions</p>'
  );
}
function rail() {
  return `<aside aria-label="Sessions"><div class="brand">${btn('home', '<img src="/pwa/icon-192.png" width="32" height="32" alt="">Pimote', 'homeBrand', 'Pimote Home')}${glyph('newSession', 'plus', 'New…')}</div><div class="railbody">${queue()}</div></aside>`;
}
function dock() {
  const waiting = group('Waiting').filter((s) => s.id !== current);
  const n = waiting[0];
  const peek = n ? `<small>Next · ${n.age} · ${waiting.length} waiting</small><strong>${n.name}</strong>` : '<strong>Queue</strong>';
  return `<footer aria-label="Sessions">${btn('working', icon('Working') + group('Working').length, 'Working', 'Working')}${btn('queue', peek, 'peek', 'Open rotation')}${btn('done', icon('Done') + group('Done').length, 'Done', 'Done')}${current ? glyph('lock', locked ? 'lock' : 'unlock', locked ? 'Unlock session' : 'Lock session') : ''}</footer>`;
}
let homeQuery = '';
let filterExpanded = '';
let homePosition = 0;

function toolbar() {
  const shortcut = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘K' : 'Ctrl+K';
  return `<header class="toolbar">${glyph('settings', 'gear', 'Open Settings', 'phone')}<b class="phone grow">Pimote</b>
  <div class="finder">${icon('search')}<input id="homeQuery" aria-label="Search Home or ask Manager" autocomplete="off" enterkeyhint="send" placeholder="Search or ask Manager…" value="${escapeText(homeQuery)}">
  <kbd class="desktop shortcut">/</kbd>${glyph('clearSearch', 'close', 'Clear search', 'clear')}${btn('askHome', icon('spark') + '<span class="desktop sendKey">↵</span><span class="phone">Ask</span>', 'ask', 'Ask Manager')}</div>
  ${btn('find', icon('command') + '<kbd class="desktop">' + shortcut + '</kbd>', 'launcher', 'Command palette')}${glyph('apps', 'grid', 'Apps')}${glyph('settings', 'gear', 'Open Settings', 'desktop')}</header>`;
}
function section(title, entries) {
  return entries.length ? `<section><h2>${title} ${count(entries.length)}</h2><div class="entries">${entries.join('')}</div></section>` : '';
}
function filterHome() {
  const term = escapeText(homeQuery.trim()).toLowerCase();
  const matches = (...values) => values.some((v) => v?.toLowerCase().includes(term));
  const matchingSessions = (id) => historyFor(id).filter((s) => (archives || !s.archived || getTask(id)?.archived) && matches(s.name, s.message));
  function groups(rows, renderRow, matchesRow) {
    return rows.flatMap((row) => {
      const conversations = matchingSessions(row.id);
      if (!conversations.length && !matchesRow(row)) {
        return [];
      }
      const history = conversations.length && filterExpanded !== row.id ? sessionRows(row.id, conversations) : '';
      return [renderRow(row) + history];
    });
  }
  const taskMatches = groups(
    tasks.filter((t) => !t.archived || archives || tab === 'Archived'),
    taskRow,
    (t) => matches(t.name, locationName(t.owner)),
  );
  const primaryMatches = groups(
    primaries.filter((p) => !p.archived || archives),
    primaryRow,
    (p) => matches(p.name, ownerPath(p), p.kind, ...p.tags),
  );
  const managers = matches('Manager') ? historyFor('manager').filter((s) => archives || !s.archived) : matchingSessions('manager');
  const appMatches = Array.from(
    apps.filter((a) => matches(a, a.replaceAll(' ', '-'))),
    (a) => btn('external', icon('grid') + a, 'appMatch outline'),
  );
  const content =
    section('Tasks', taskMatches) +
    section('Primary workspaces', primaryMatches) +
    (managers.length ? `<section><h2>Manager</h2>${sessionRows('manager', managers)}</section>` : '') +
    section('Apps', appMatches);
  return `<div class="content filtered">${
    content ||
    `<div class="nothing"><p role="status">No matching tasks, workspaces, sessions or apps.</p>
  ${btn('askHome', icon('spark') + '<span>Ask Manager “' + escapeText(homeQuery.trim()) + '”</span><kbd class="desktop">↵</kbd>', 'invitation')}</div>`
  }</div>`;
}
function updateHome(value) {
  const main = $('main');
  if (!homeQuery.trim()) {
    homePosition = main.scrollTop;
  }
  homeQuery = value;
  filterExpanded = '';
  if ($('#homeQuery').value !== value) {
    $('#homeQuery').value = value;
  }
  main.innerHTML = home();
  main.scrollTop = value.trim() ? 0 : homePosition;
}
function homeKeys(event) {
  const key = event.key;
  if (!['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(key)) {
    return;
  }
  event.preventDefault();
  const selected = $('.filtered .highlight');
  if (key === 'Escape') {
    if (selected) {
      selected.classList.remove('highlight');
    } else if (homeQuery) {
      updateHome('');
    } else {
      event.target.blur();
    }
    return;
  }
  if (!homeQuery.trim()) {
    return;
  }
  if (key === 'Enter') {
    if (selected) {
      selected.click();
    } else {
      act('askHome');
    }
    return;
  }
  const rows = [...document.querySelectorAll('.filtered .taskrow,.filtered .primaryrow,.filtered .history .go,.filtered .appMatch')];
  if (!rows.length) {
    return;
  }
  const step = key === 'ArrowDown' ? 1 : -1;
  const index = selected ? rows.indexOf(selected) + step : step === 1 ? 0 : rows.length - 1;
  selected?.classList.remove('highlight');
  const nextRow = rows[(index + rows.length) % rows.length];
  nextRow.classList.add('highlight');
  nextRow.scrollIntoView({ block: 'nearest' });
}
const otherUsers = { drafts: ['Mira'], cache: ['Mira', 'Jon'], build: ['Jon'], latency: ['Mira'] };
function openUsers(s) {
  if (s.archived || getTask(s.where)?.archived) {
    return [];
  }
  return [...(s.state === 'Closed' ? [] : ['You']), ...(otherUsers[s.id] ?? [])];
}
function activity(id) {
  const open = historyFor(id).filter((s) => openUsers(s).length);
  if (!open.length) {
    return '';
  }
  const users = [...new Set(open.flatMap(openUsers))].sort((a, b) => (a === 'You' ? -1 : b === 'You' ? 1 : a.localeCompare(b)));
  const people = users.length > 3 ? users.slice(0, 2).join(', ') + ' +' + (users.length - 2) : users.join(', ');
  return `<span class="activity" title="${open.length} open session${open.length > 1 ? 's' : ''} in ${locationName(id)}: ${users.join(', ')}"><span>${icon('session')}${open.length} open</span><span class="desktop">${people}</span></span>`;
}
function sessionRows(id, rows = historyFor(id).filter((s) => !s.archived || archives || getTask(id)?.archived)) {
  const history = rows
    .map((s) => {
      const names = openUsers(s);
      const status = s.archived ? 'Archived' : getTask(id)?.archived ? 'Read only' : names.length ? 'Open · ' + names.join(', ') : 'Closed';
      const face = `${icon('session')}<span class="grow"><b>${s.name}</b><small>${status}${names.length && s.state !== 'Closed' ? ' · ' + s.state : ''} · ${s.age}</small></span>`;
      return `<div class="line">${btn('open:' + s.id, face, 'go')}${glyph('options:' + s.id, 'more', 'Options for ' + s.name)}</div>`;
    })
    .join('');
  return `<div class="history">${history || '<small>No sessions yet</small>'}</div>`;
}
function listTitle(label, total, action, link, title) {
  return `<div class="listTitle"><h3>${label} ${count(total)}</h3>${action ? btn(action, icon('plus') + link, 'listLink', title) : ''}</div>`;
}
function sessionList(row) {
  const primary = !row.owner && capable(row);
  const title = primary ? 'New session in ' + row.name + ' · original files' : 'New session in ' + row.name;
  const saved = historyFor(row.id).filter((s) => !s.archived);
  const archived = historyFor(row.id).length - saved.length;
  const extra = archived && (archives || getTask(row.id)?.archived) ? `<small>Also showing ${archived} archived</small>` : '';
  return `<div class="related">${listTitle(primary ? 'Primary sessions' : 'Sessions', saved.length, row.archived ? null : 'start:' + row.id, 'New session', title)}${extra}${sessionRows(row.id)}</div>`;
}
function taskDetail(t) {
  const p = getPrimary(t.owner);
  const base = t.base ? btn('reveal:' + t.base, icon('stack') + 'Based on ' + locationName(t.base), 'baseLink') : '';
  const members = p.kind === 'hub' ? `<span>API · Dedicated</span><span>Web · ${t.shared ? 'Shared' : 'Dedicated'}</span><span>Designer · Shared</span>` : '';
  const checkouts = t.archived ? '<span>Checkouts removed · Final 7e02c9d</span>' : `<span>${p.name} · Dedicated worktree</span>${members}`;
  return `<div class="detail"><div class="checkoutLine">${base}${checkouts}</div>${sessionList(t)}</div>`;
}
function taskRow(t) {
  const p = getPrimary(t.owner);
  const open = (homeQuery.trim() ? filterExpanded : expanded) === t.id;
  const ready = t.ready && !t.archived;
  const subtitle = p.name + (t.archived ? ' · Archived' : t.base ? ' · Stacked' : t.shared ? ' · Shared member' : '');
  const face = `${icon(open ? 'down' : 'right')}<span class="tile">${icon(t.archived ? 'archive' : t.base ? 'stack' : 'task')}</span>
    <span class="grow"><b>${t.name}</b><small>${subtitle}${ready ? '<span class="ready">Ready</span>' : ''}</small></span>
    ${activity(t.id)}<small class="age">${t.age}</small>`;
  const clean =
    ready && tab === 'Cleanup' && !homeQuery.trim()
      ? btn('cleanup:' + t.id, icon('delete') + '<span class="desktop">Cleanup</span>', 'listLink cleanupIcon', 'Cleanup · ' + t.name)
      : '';
  const actions = t.archived
    ? btn('restore:' + t.id, icon('restore') + 'Restore', 'listLink', 'Restore ' + t.name)
    : glyph('taskMenu:' + t.id, 'more', 'Task actions for ' + t.name);
  return `<div id="r-${t.id}" class="entry ${open ? 'selected' : ''}"><div class="line rowHead">
    ${btn('expand:' + t.id, face, 'taskrow')}${clean}${actions}</div>${open ? taskDetail(t) : ''}</div>`;
}
function workspaceInfo(p) {
  const chips = [];
  if (p.archived) {
    chips.push('<span>Archived</span>');
  }
  if (p.kind === 'repo') {
    chips.push(`<span class="branch ${p.id === 'pi' ? 'dirty' : ''}" title="${p.info}">${p.info.split(' · ')[0]}</span>`);
  } else if (p.id === 'pl') {
    chips.push('<span class="branch">API · main</span>', '<span class="branch">Web · main</span>');
  } else {
    chips.push(`<small>${p.info}</small>`);
  }
  for (const tag of p.tags) {
    chips.push(`<span class="workspaceTag">${tag}</span>`);
  }
  return `<span class="chips">${chips.join('')}</span>`;
}
function primaryTasks(p, rows) {
  const links = rows
    .map((t) =>
      btn(
        'reveal:' + t.id,
        `${icon(t.base ? 'stack' : 'task')}<span class="grow">${t.name}</span>${t.ready ? '<span class="ready">Ready</span>' : ''}${icon('arrow')}`,
        'taskLink',
        'Open ' + t.name + ' in Tasks',
      ),
    )
    .join('');
  return `<div class="related">${listTitle('Active tasks', rows.length, 'create:' + p.id, 'New task', 'New task in ' + p.name)}${links || '<small>No active tasks</small>'}</div>`;
}
function primaryRow(p) {
  const open = (homeQuery.trim() ? filterExpanded : expanded) === p.id;
  const owned = forOwner(p.id);
  const summary = owned.length ? `<span class="ownedCount">${owned.length} ${owned.length === 1 ? 'task' : 'tasks'}</span>` : '';
  const face = `${icon(open ? 'down' : 'right')}${icon(p.kind)}<span class="grow"><b>${p.name}${summary}</b>${workspaceInfo(p)}</span>${activity(p.id)}`;
  return `<div id="r-${p.id}" class="entry ${open ? 'selected' : ''}"><div class="line rowHead">
    ${btn('expand:' + p.id, face, 'primaryrow')}
    ${glyph('favorite:' + p.id, 'star', p.fav ? 'Remove favorite' : 'Favorite', p.fav ? 'favorite' : '')}
    ${glyph('manage:' + p.id, 'more', 'Manage ' + p.name)}</div>
    ${open ? `<div class="detail"><small class="path">${ownerPath(p)}</small><div class="relatedLists">${capable(p) ? primaryTasks(p, owned) : ''}${sessionList(p)}</div></div>` : ''}</div>`;
}
function directory() {
  const ps = primaries.filter((p) => archives || !p.archived).sort((a, b) => Number(Boolean(b.fav)) - Number(Boolean(a.fav)));
  return `<section class="directory"><div class="line"><h2>Primary workspaces</h2><div class="space"></div>${glyph('folders', folders ? 'list' : 'folder', folders ? 'Recent first' : 'Group by folder')}${glyph('directory', 'vertical', 'Workspace actions')}</div><div class="entries">${
    folders
      ? ['~/repos', '~/repos/people']
          .map(
            (f, i) =>
              `<details open><summary>${f}</summary>${ps
                .filter((p) => Number(ownerPath(p).includes('/people/')) === i)
                .map(primaryRow)
                .join('')}</details>`,
          )
          .join('')
      : ps.map(primaryRow).join('')
  }</div>${btn('workspace', icon('plus') + 'Create workspace', 'text')}</section>`;
}
function cleanupGroups(rows) {
  const owners = [...new Set(rows.map((t) => t.owner))];
  const grouped = owners.length < rows.length;
  return owners
    .map((id) => {
      const batch = rows.filter((t) => t.owner === id);
      const action =
        batch.length > 1 ? btn('bulk:' + id, icon('delete') + 'Clean up all (' + batch.length + ')', 'listLink', 'Clean up all ready tasks in ' + locationName(id)) : '';
      const groupTitle = grouped ? `<div class="listTitle"><h3>${locationName(id)}</h3>${action}</div>` : '';
      return `<div class="cleanupGroup">${groupTitle}${batch.map(taskRow).join('')}</div>`;
    })
    .join('');
}
function home() {
  if (homeQuery.trim()) {
    return filterHome();
  }
  const owned = tasks.filter((t) => !owner || owner === t.owner);
  const active = owned.filter((t) => !t.archived);
  const lists = { Active: active, Cleanup: active.filter((t) => t.ready), Archived: owned.filter((t) => t.archived) };
  const tabs = Object.entries(lists)
    .map(([key, list]) => btn('tab:' + key, (key === 'Cleanup' ? icon('delete') : '') + key + count(list.length), key === tab ? 'on' : ''))
    .join('');
  const filter = btn('filterMenu', icon('filter') + '<span class="desktop">' + (owner ? locationName(owner) : 'All workspaces') + '</span>', 'filter', 'Filter by workspace');
  const rows = lists[tab];
  const empty = {
    Active: 'No active tasks. Start a task to work in an isolated checkout.',
    Cleanup: 'No tasks ready for cleanup. Choose “Mark ready for cleanup” from a task’s … menu.',
    Archived: 'No archived tasks.',
  };
  const more = tab !== 'Cleanup' && rows.length > 6;
  const list = tab === 'Cleanup' ? cleanupGroups(rows) : (allRows ? rows : rows.slice(0, 6)).map(taskRow).join('');
  return `<div class="content"><div class="line"><h1>Tasks</h1><div class="space"></div>${btn(owner ? 'create:' + owner : 'pick', icon('plus') + 'New task', 'primary')}</div>
  <div class="tabs line">${tabs}<div class="space"></div>${filter}</div>
  ${owner ? btn('filter:', locationName(owner) + icon('close'), 'tag') : ''}
  <div class="entries">${list || '<div class="empty">' + empty[tab] + '</div>'}</div>
  ${more ? btn('all', allRows ? 'Show fewer' : 'Show all ' + rows.length + ' tasks', 'text') : ''}${directory()}</div>`;
}
function completionButton(s) {
  const last = getTask(s.where) && historyFor(s.where).every((row) => row.archived || row.id === s.id);
  return last ? btn('decision:' + s.id, icon('delete') + 'Cleanup…', 'listLink') : btn('archiveSession:' + s.id, icon('archive') + 'Archive session…', 'listLink');
}
function conversation() {
  const s = getSession(current);
  return `<div class="conversation"><div class="line">${glyph('home', 'back', 'Back to Home')}<div class="grow"><b>${s.name}</b><small>${locationName(s.where)} · ${s.state}</small></div></div>
  <div class="messages">${s.message ? `<small>Assistant</small><p>${s.message}</p>` : ''}${s.reply ? `<small>You</small><p>${s.reply}</p>` : ''}${s.state === 'Done' ? completionButton(s) : ''}</div>
  <div class="desktop sessionControls">${glyph('lock', locked ? 'lock' : 'unlock', locked ? 'Unlock session' : 'Lock session', locked ? 'on' : '')}${glyph('park:' + s.id, 'Parked', 'Park session')}</div>${dock()}
  <form data-form="reply" class="line"><input name="text" aria-label="Message" placeholder="Send a message" required><button aria-label="Send">${icon('send')}</button></form></div>`;
}
function render() {
  $('#preview b').textContent = current ? 'Session preview' : 'Home prototype';
  const prev = $('main');
  if (prev && !prev.querySelector('.conversation')) {
    scroll = prev.scrollTop;
  }
  $('#app').innerHTML = rail() + `<div class="body">${current ? '' : toolbar()}<main>${current ? conversation() : home()}</main>${current ? '' : dock()}</div>`;
  if (!current) {
    $('main').scrollTop = scroll;
  }
  $('#app').inert = !!activeDialog;
}

function dismiss() {
  const returnToFilter = activeDialog === 'find' && homeQuery;
  activeDialog = '';
  stack = [];
  $('#overlay').replaceChildren();
  $('#app').inert = false;
  if (returnToFilter) {
    $('#homeQuery')?.focus();
  }
}
function back() {
  const previous = stack.pop();
  if (!previous) {
    return dismiss();
  }
  activeDialog = '';
  search = previous.search;
  highlight = previous.highlight;
  act(previous.action, true);
  if ($('.sheetbody')) {
    ($('#results') ?? $('.sheetbody')).scrollTop = previous.top;
  }
}
function sheet(title, body) {
  $('#app').inert = true;
  $('#overlay').innerHTML =
    `<div class="shade" data-view="${activeDialog.split(':')[0]}"><section class="sheet" role="dialog" aria-modal="true" aria-label="${title}"><header>${stack.length ? glyph('back', 'back', 'Back') : ''}<h3>${title}</h3><div class="space"></div>${glyph('dismiss', 'close', 'Close')}</header><div class="sheetbody">${body}</div></section></div>`;
  if (['queue', 'done', 'working'].includes(activeDialog)) {
    const shade = $('.shade');
    shade.classList.add('rotationSheet');
    shade.style.bottom = $('#frame').getBoundingClientRect().bottom - $('#app footer').getBoundingClientRect().top + 'px';
    $('.sheet').insertAdjacentHTML('afterend', dock());
    $('.rotationSheet footer [data-act="' + activeDialog + '"]').setAttribute('aria-expanded', 'true');
  }
  ($('.sheet [autofocus]') ?? $('.sheet button'))?.focus();
}
function option(action, text, detail = '', symbol = 'right') {
  return btn(action, `${icon(symbol)}<span class="grow">${text}${detail ? `<small>${detail}</small>` : ''}</span>`, 'option');
}
function form(action, fields, submit) {
  return `<form data-form="${action}">${fields}<button class="primary submit">${submit}</button></form>`;
}
function workspaceHit(row) {
  const task = !!row.owner;
  const detail = task ? locationName(row.owner) + (row.ready ? ' · Ready' : ' · Task') : ownerPath(row) + ' · Original files';
  const symbol = task ? (row.base ? 'stack' : 'task') : row.kind;
  const hit = option('start:' + row.id, row.name, detail, symbol);
  if (mode) {
    return hit;
  }
  return `<div class="workspaceHit">${hit}${btn('actions:' + row.id, 'Actions ' + icon('right'), 'moreActions', 'Actions for ' + row.name)}</div>`;
}

function workspaceActions(row, returning) {
  const id = row.id;
  const task = !!row.owner;
  const actions = [];
  if (task) {
    actions.push(option('stack:' + id, 'Stack task…', 'Start from this task’s commits', 'stack'));
    if (row.ready) {
      actions.push(option('cleanup:' + id, 'Cleanup…', 'Archive this task and remove dedicated worktrees', 'delete'));
    }
    actions.push(option('ready:' + id, row.ready ? 'Undo ready' : 'Mark ready for cleanup', '', 'done'));
  } else if (capable(row)) {
    actions.push(option('create:' + id, 'New task…', 'Start in an isolated checkout', 'task'));
  }
  actions.push(
    option('start:' + id, 'New session', task ? 'Use this task’s checkout' : 'Use the original files', 'session'),
    option('reveal:' + id, 'Show on Home', 'View sessions and details', 'list'),
  );
  if (!task) {
    actions.push(option('manage:' + id, 'Manage workspace…', '', 'gear'));
  }
  sheet(
    row.name,
    `<small>${task ? locationName(row.owner) + ' · Task workspace' : ownerPath(row) + ' · Primary workspace'}</small><div id="workspaceActions">${actions.join('')}</div><small class="desktop">← Back · ↑ ↓ Choose · Enter Run</small>`,
  );
  const choices = document.querySelectorAll('#workspaceActions button');
  choices[returning ? highlight : 0].focus();
}
function results() {
  const q = search.trim().toLowerCase();
  const prefix = mode ? '' : q.match(/^[@#>]/)?.[0];
  const term = prefix ? q.slice(1).trim() : q;
  const match = (...words) => words.join(' ').toLowerCase().includes(term);

  const nameRank = ({ name }) => (name.toLowerCase() === term ? 0 : name.toLowerCase().startsWith(term) ? 1 : 2);
  const byName = (a, b) => nameRank(a) - nameRank(b);
  const ps = primaries.filter((p) => (archives || !p.archived) && match(p.name, ownerPath(p), p.tags, p.kind)).sort(byName);
  const ts = tasks.filter((t) => !t.archived && match(t.name, locationName(t.owner))).sort(byName);
  let html = '';
  function add(title, list) {
    if (list.length) {
      html += `<h4>${title}</h4>${list.join('')}`;
    }
  }

  if (!prefix || prefix === '#') {
    if (mode === 'pick') {
      add(
        'Primary workspaces · isolated checkout',
        Array.from(ps.filter(capable), (p) => option('create:' + p.id, p.name, ownerPath(p), 'task')),
      );
    } else {
      add('Primary workspaces · New session', ps.map(workspaceHit));
      if (mode !== 'primary') {
        add('Task workspaces · New session', ts.map(workspaceHit));
      }
    }
  }
  if (!mode && (!prefix || prefix === '@')) {
    add(
      'Conversations',
      Array.from(
        sessions.filter(
          (s) =>
            (archives || (!s.archived && !getTask(s.where)?.archived && !getPrimary(s.where)?.archived)) &&
            match(s.name, s.message, locationName(s.where), getTask(s.where) ? locationName(getTask(s.where).owner) : ''),
        ),
        (s) => option('open:' + s.id, s.name, `${locationName(s.where)} · ${s.state}`, 'session'),
      ),
    );
  }

  if (!mode && (!prefix || prefix === '>')) {
    const commands = [
      ['pick', 'New task…', 'task'],
      ['primary', 'New session in primary…', 'repo'],
      ['newSession', 'New session in existing workspace…', 'session'],
      ['workspace', 'Create workspace…', 'folder'],
      ['manager', 'Ask Manager', 'spark'],
      ['home', 'Go Home', 'home'],
      ...(next() ? [['open:' + next().id, 'Open next', 'arrow']] : []),
      ['settings', 'Settings', 'gear'],
    ];
    if (current && prefix === '>') {
      const id = getSession(current).where;
      const t = getTask(id);
      const p = getPrimary(t?.owner ?? id);
      commands.unshift(['start:' + id, 'New session in ' + locationName(id), 'session']);
      if (p && capable(p)) {
        commands.unshift(['create:' + p.id, 'New task in ' + p.name, 'task']);
      }
      if (t) {
        commands.unshift(['stack:' + id, 'Stack on ' + t.name, 'stack']);
      }
    }
    add(
      'Commands',
      Array.from(
        commands.filter(([, label]) => match(label)),
        ([key, label, symbol]) => option(key, label, '', symbol),
      ),
    );
  }

  if (!mode && !prefix) {
    add(
      'Apps',
      Array.from(
        apps.filter((a) => match(a)),
        (a) => option('external', a, '', 'grid'),
      ),
    );
    if (archives) {
      add(
        'Archived tasks',
        Array.from(
          tasks.filter((t) => t.archived && match(t.name)),
          (t) => option('reveal:' + t.id, t.name, locationName(t.owner), 'archive'),
        ),
      );
    }
  }
  $('#results').innerHTML = html || '<p>No matches. Try a different name.</p>';

  selectHit(0);
}
function hits() {
  return [...document.querySelectorAll('#results .option')];
}
function selectHit(delta) {
  const rows = hits();
  if (!rows.length) {
    return;
  }
  if (highlight < 0) {
    if (!delta) {
      return;
    }
    highlight = delta > 0 ? 0 : rows.length - 1;
  } else {
    highlight = (highlight + delta + rows.length) % rows.length;
  }
  rows.forEach((row, i) => row.classList.toggle('highlight', i === highlight));
  if (delta) {
    rows[highlight].scrollIntoView({ block: 'nearest' });
  }
}
function find(key, returning) {
  if (!returning) {
    search = '';
    highlight = -1;
  }
  mode = key === 'find' ? '' : key;
  const labels = { find: 'Find or start work', pick: 'New task', newSession: 'New session', primary: 'New session in primary' };
  const hint = mode ? 'Choose a workspace…' : 'Search workspaces, sessions, or commands…';
  sheet(
    labels[key],
    `<div class="paletteSearch">${icon('search')}<input id="query" aria-label="Search" autofocus placeholder="${hint}" value="${escapeText(search)}"></div>
    <div id="results"></div>
    ${mode ? '' : `<div class="commandHints"><span class="desktop"><kbd>↑ ↓</kbd> select <kbd>↵</kbd> open <kbd>→</kbd> actions</span><span># workspaces · @ sessions · &gt; commands</span>${btn('archives', archives ? 'Hide archived' : 'Include archived', 'text')}</div>`}`,
  );
  $('#query').setSelectionRange(search.length, search.length);
  results();
}
function taskForm(id, base) {
  const p = getPrimary(id);
  sheet(
    base ? 'Stack task' : 'New task',
    form(
      'task:' + id,
      `<div class="hint"><b>${p.name}</b> · Isolated worktree<small>${ownerPath(p)}</small></div><label>Task name<input name="name" maxlength="160" required autofocus placeholder="What are you working on?" ></label><label>Start from<select name="base"><option value="">Default branches</option>${forOwner(
        id,
      )
        .map((t) => `<option value="${t.id}" ${base === t.id ? 'selected' : ''}>Stack on ${t.name}</option>`)
        .join(
          '',
        )}</select></label><small id="baseHelp">${base ? 'Committed changes only. Later changes won’t sync.' : 'A separate checkout. Original files stay in place.'}</small><details><summary>${p.kind === 'hub' ? 'Customize members' : 'Choose branch'}</summary><label>${p.name}<select><option>Inherit starting point</option><option>main</option><option>release</option></select></label>${p.kind === 'hub' ? '<label>API<select><option>Dedicated worktree</option></select></label><label>Web<select name="web"><option>Dedicated worktree</option><option>Shared</option></select></label><small>Sharing uses live primary files. Designer is always shared.</small>' : ''}</details>`,
      'Create & start session',
    ),
  );
}
function openSession(s) {
  dismiss();
  if (s.state === 'Closed') {
    s.state = 'Waiting';
  }
  if (s.state === 'Parked') {
    s.state = s.was || 'Waiting';
  }
  current = s.id;
  locked = !!s.locked;
  render();
}
function start(id, message = '') {
  const s = { id: 's' + sessions.length, where: id, name: message || 'New session', age: 'now', message: '', reply: message, state: message ? 'Working' : 'Drafts' };
  sessions.push(s);
  openSession(s);
}
function jump(id) {
  homeQuery = '';
  dismiss();
  current = '';
  expanded = id;
  const t = getTask(id);
  if (t) {
    owner = '';
    tab = t.archived ? 'Archived' : 'Active';
    allRows = true;
  }
  render();
  const target = $('#r-' + id);
  target?.scrollIntoView({ block: 'nearest' });
  target?.querySelector('button')?.focus({ preventScroll: true });
}
function openInTask(t) {
  return historyFor(t.id).filter((s) => openUsers(s).length);
}
function cleanup(ids) {
  const rows = ids.map(getTask);
  const primary = getPrimary(rows[0].owner);
  const eligible = rows.filter((t) => !openInTask(t).length);
  const items = rows
    .map((t) => {
      const open = openInTask(t);
      const dedicated = [primary.name];
      if (primary.kind === 'hub') {
        dedicated.push('API');
        if (!t.shared) {
          dedicated.push('Web');
        }
      }
      const info = open.length
        ? `<small class="blocked">Close ${open.map((s) => `${s.name} (${openUsers(s).join(', ')})`).join(' and ')} first.</small>`
        : `<small>Task worktrees: ${dedicated.join(', ')}</small>`;
      return `<li><b>${t.name}</b>${info}</li>`;
    })
    .join('');
  const confirm = eligible.length
    ? btn('confirm:' + eligible.map((t) => t.id).join(','), icon('delete') + `Clean up ${eligible.length} task${eligible.length === 1 ? '' : 's'}`, 'primary')
    : '';
  sheet(
    'Cleanup',
    `<div class="cleanupBody"><p>${eligible.length ? `Archive ${rows.length === 1 ? 'this task' : 'eligible tasks'} in <b>${primary.name}</b> and remove ${rows.length === 1 ? 'its' : 'their'} dedicated worktrees?` : 'Cleanup is blocked by open sessions.'}</p>
  <ul>${items}</ul>
  ${eligible.length ? '<p>Primary files, shared files and conversation history stay. Git-ignored files in removed worktrees will be deleted. Unsafe tasks are skipped.</p>' : '<p>No files have been removed.</p>'}
  <div class="confirmLine">${btn('back', eligible.length ? 'Cancel' : 'Close')}${confirm}</div></div>`,
  );
}
function actionList(key, id) {
  const p = getPrimary(id),
    s = getSession(id);
  switch (key) {
    case 'filterMenu':
      return ['Filter tasks', option('filter:', 'All workspaces') + Array.from(primaries.filter(capable), (w) => option('filter:' + w.id, w.name, ownerPath(w), w.kind)).join('')];
    case 'apps':
      return ['Apps', apps.map((a) => option('external', a, 'Open in new tab', 'grid')).join('')];
    case 'settings':
      return [
        'Settings',
        option('auto', `Auto-advance · ${auto ? 'On' : 'Off'}`, 'After a reply reaches the agent', 'arrow') +
          option('external', 'Appearance, accounts & files', '', 'gear') +
          option('external', 'Manage Apps', '', 'grid'),
      ];
    case 'rotation': {
      const task = getTask(s.where);
      const whole = task && s.state === 'Done' && historyFor(s.where).every((row) => row.archived || row === s);
      return [
        s.name,
        option('external', 'Invite to chat', '', 'invite') +
          (s.state === 'Parked' ? option('unpark:' + id, 'Unpark session', '', 'Parked') : option('park:' + id, 'Park session', '', 'Parked')) +
          option('detach:' + id, 'Close session', '', 'close') +
          option((whole ? 'decision:' : 'archiveSession:') + id, whole ? 'Archive entire task' : 'Archive session', '', 'archive') +
          '<hr>' +
          option('external', 'Copy session ID', '', 'copy') +
          option('external', 'Copy session file', '', 'copy') +
          (task ? '' : option('external', 'Delete session', '', 'delete')),
      ];
    }
    case 'options':
      return [
        s.name,
        `${s.state !== 'Closed' ? option('open:' + id, s.state === 'Parked' ? 'Return to queue' : 'Open session') + option('detach:' + id, 'Close for me', 'Keep saved conversation', 'close') + (s.state !== 'Parked' ? option('park:' + id, 'Park…', '', 'Parked') : '') + option('external', 'Invite…', '', 'invite') : ''}${option('rename:' + id, 'Rename…', '', 'rename')}${option('external', 'View session changes', '', 'branch')}${s.state === 'Done' && getTask(s.where) && historyFor(s.where).every((row) => row.archived || row === s) ? option('decision:' + id, 'Cleanup…', '', 'delete') : option('archiveSession:' + id, s.archived ? 'Unarchive session' : 'Archive session…', 'For everyone', 'archive')}${option('external', 'Delete permanently…', '', 'delete')}`,
      ];
    case 'park':
      return ['Park session', option('pause:' + id, 'Until I return it') + option('pause:' + id, 'For one hour') + option('external', 'Until selected tasks are archived…')];
    case 'directory':
      return [
        'Primary workspaces',
        option('archives', archives ? 'Hide archived' : 'Show archived', '', 'archive') + option('inactive', 'Archive inactive sessions…', '', 'archive'),
      ];
    case 'taskMenu': {
      const task = getTask(id);
      const cleanupLink = task.ready && (tab !== 'Cleanup' || homeQuery.trim()) ? option('cleanup:' + id, 'Cleanup…', '', 'delete') : '';
      return [
        task.name,
        option('stack:' + id, 'Stack task…', '', 'stack') +
          (task.shared ? option('isolate:' + id, 'Isolate Web…', '', 'repo') : '') +
          '<hr>' +
          option('ready:' + id, task.ready ? 'Undo ready' : 'Mark ready for cleanup', '', 'done') +
          cleanupLink,
      ];
    }
    case 'manage':
      return [
        p.name,
        option('tags:' + id, 'Edit tags…', p.tags.join(', '), 'tag') +
          option('external', 'Edit AGENTS.md…', '', 'Drafts') +
          (['hub', 'team'].includes(p.kind) ? option('external', 'Manage members…', '', 'network') : '') +
          '<hr>' +
          option('archivePrimary:' + id, p.archived ? 'Restore workspace' : 'Archive workspace…', '', p.archived ? 'restore' : 'archive'),
      ];
  }
}
let menuTrigger;
function closeMenu(restoreFocus = false) {
  const trigger = menuTrigger;
  if (!trigger) {
    return;
  }
  menuTrigger = undefined;
  $('#actionMenu').remove();
  trigger.removeAttribute('aria-expanded');
  if (restoreFocus) {
    trigger.focus({ preventScroll: true });
  }
}
function showMenu(trigger, title, items) {
  const anchor = trigger.getBoundingClientRect();
  if (trigger === menuTrigger) {
    return closeMenu(true);
  }
  const origin = trigger.closest('#actionMenu') ? menuTrigger : trigger;
  closeMenu();
  menuTrigger = origin;
  origin.setAttribute('aria-expanded', 'true');
  const frame = $('#frame');
  const bounds = frame.getBoundingClientRect();
  const menu = document.createElement('div');
  menu.id = 'actionMenu';
  menu.setAttribute('role', 'menu');
  menu.innerHTML = `<div class="menuTitle">${title}</div>${items}`;
  menu.setAttribute('aria-label', menu.firstElementChild.textContent);
  const buttons = [...menu.querySelectorAll('button')];
  buttons.forEach((button) => {
    button.setAttribute('role', 'menuitem');
    button.tabIndex = -1;
  });
  frame.append(menu);
  const gap = 4,
    edge = 8;
  const width = menu.offsetWidth,
    height = menu.offsetHeight;
  const maxLeft = bounds.width - width - edge,
    maxTop = bounds.height - height - edge;
  const below = anchor.bottom - bounds.top + gap;
  const above = anchor.top - bounds.top - height - gap;
  const right = anchor.right - bounds.left + gap;
  const left = anchor.left - bounds.left - width - gap;
  const beside = below > maxTop && above < edge;
  const x = beside ? (right <= maxLeft ? right : left) : anchor.right - bounds.left - width;
  const y = beside ? anchor.top - bounds.top : below <= maxTop ? below : above;
  menu.style.left = Math.max(edge, Math.min(x, maxLeft)) + 'px';
  menu.style.top = Math.max(edge, Math.min(y, maxTop)) + 'px';
  buttons[0].focus({ preventScroll: true });
  menu.onkeydown = (event) => {
    const index = buttons.indexOf(document.activeElement);
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length].focus();
    }
  };
}
document.addEventListener('pointerdown', (event) => {
  if (menuTrigger && !menuTrigger.contains(event.target) && !event.target.closest('#actionMenu')) {
    closeMenu();
  }
});
document.addEventListener(
  'scroll',
  (event) => {
    if (menuTrigger && event.target !== $('#actionMenu')) {
      closeMenu();
    }
  },
  true,
);
new ResizeObserver(() => closeMenu()).observe($('#frame'));

function act(action, returning = false, trigger) {
  const [key, id = ''] = action.split(':');
  const t = getTask(id),
    p = getPrimary(id),
    s = getSession(id);
  const menu = actionList(key, id);
  if (menu && trigger && $('#frame').clientWidth >= 768) {
    return showMenu(trigger, ...menu);
  }
  closeMenu();
  const previous = activeDialog;
  if (key === 'back') {
    return back();
  }
  if (key === 'dismiss') {
    return dismiss();
  }
  if (previous && previous !== action) {
    stack.push({ action: previous, search, highlight, top: ($('#results') ?? $('.sheetbody'))?.scrollTop ?? 0 });
  }
  activeDialog = action;
  if (menu) {
    return sheet(...menu);
  }
  switch (key) {
    case 'find':
    case 'newSession':
    case 'primary':
    case 'pick':
      return find(key, returning);
    case 'actions':
      return workspaceActions(t ?? p, returning);
    case 'create':
    case 'stack':
      return taskForm(t?.owner ?? id, t?.id);
    case 'working':
      return sheet('Working', queue(['Working']));
    case 'done':
      return sheet('Done', queue(['Done']));
    case 'queue':
      return sheet('Your rotation', btn('newSession', icon('plus') + 'New…', 'option') + queue(['Waiting', 'Parked', 'Drafts']));
    case 'home':
      current = '';
      break;
    case 'open':
      if (s.archived || getTask(s.where)?.archived) {
        return sheet(
          'Conversation preview',
          `<h3>${s.name}</h3><p>${s.message || 'No messages'}</p>${getTask(s.where)?.archived ? btn('restore:' + s.where, 'Restore task…', 'outline') : btn('unarchive:' + id, 'Unarchive & resume', 'outline')}`,
        );
      }
      return openSession(s);
    case 'start':
      return start(id);
    case 'clearSearch':
      dismiss();
      updateHome('');
      $('#homeQuery').focus();
      return;
    case 'askHome': {
      const text = escapeText(homeQuery.trim());
      if (!text) {
        return dismiss();
      }
      updateHome('');
      return start('manager', text);
    }
    case 'expand':
      if (homeQuery.trim()) {
        dismiss();
        filterExpanded = filterExpanded === id ? '' : id;
        const selected = $('.filtered .highlight');
        $('main').innerHTML = home();
        const row = $('#r-' + id + ' button');
        if (selected) {
          row.classList.add('highlight');
        }
        row.scrollIntoView({ block: 'nearest' });
        return;
      }
      expanded = expanded === id ? '' : id;
      break;
    case 'reveal':
      return jump(id);
    case 'tab':
      tab = id;
      expanded = '';
      allRows = false;
      break;
    case 'all':
      allRows = !allRows;
      break;
    case 'filter':
      homeQuery = '';
      owner = id;
      expanded = '';
      tab = 'Active';
      break;
    case 'folders':
      folders = !folders;
      break;
    case 'ready':
      t.ready = !t.ready;
      notice(t.ready ? 'Ready for cleanup. No files removed.' : 'Ready mark removed');
      break;
    case 'cleanup':
      return cleanup([id]);
    case 'bulk':
      return cleanup(
        Array.from(
          forOwner(id).filter((r) => r.ready),
          (r) => r.id,
        ),
      );
    case 'confirm': {
      const skipped = [];
      let n = 0;
      for (const target of id.split(',')) {
        const row = getTask(target);
        if (!row.ready || row.archived || openInTask(row).length) {
          skipped.push(row.name);
        } else {
          row.archived = true;
          row.ready = false;
          n++;
        }
      }
      expanded = '';
      notice(`${n} archived.${skipped.length ? ' Close open sessions in ' + skipped.join(', ') + '.' : ' History is in Archived.'}`);
      break;
    }
    case 'restore':
      return sheet(
        'Restore ' + t.name,
        form(
          'restore:' + id,
          `<p>Recreate the worktrees, keeping existing conversations closed.</p><label>${locationName(t.owner)}<select name="revision"><option>Final commit · 7e02c9d</option><option>Landed commit · 31dfc80</option><option>Current branch</option><option>Custom branch or commit</option></select></label><input name="custom" hidden placeholder="Branch or full commit ID">`,
          'Restore task',
        ),
      );
    case 'isolate':
      if (openInTask(t).length) {
        return sheet('Isolate Web', '<p>Close this task’s sessions before creating a dedicated checkout. Shared edits will stay in the primary.</p>');
      }
      t.shared = false;
      t.ready = false;
      break;
    case 'manager':
      return sheet(
        'Manager',
        form('manager', `<textarea name="text" autofocus required placeholder="Ask the manager…">${managerDraft}</textarea>`, 'Send') +
          '<h4>Previous conversations</h4>' +
          sessionRows('manager'),
      );
    case 'auto':
      auto = !auto;
      notice(auto ? 'Auto-advance enabled' : 'Auto-advance disabled');
      break;
    case 'rename':
      return sheet('Rename session', form('rename:' + id, `<input name="name" maxlength="120" required autofocus value="${s.name}">`, 'Save'));
    case 'decision':
      if (getTask(s.where) && historyFor(s.where).every((row) => row.archived || row.id === id)) {
        return sheet(
          'Cleanup',
          `<p><b>${locationName(s.where)}</b> · ${s.name}</p><p>This is the last unarchived session. Archiving the task closes it for everyone and removes the dedicated checkout, including Git-ignored files. History stays available.</p>${btn('finish:' + id, icon('delete') + 'Archive entire task', 'primary submit')}`,
        );
      }
      return sheet(
        'Archive session',
        `<p>${s.name} · ${locationName(s.where)}</p>` + option('archiveSession:' + id, 'Archive session…', 'Keep the conversation in history', 'archive'),
      );
    case 'finish':
      getTask(s.where).archived = true;
      getTask(s.where).ready = false;
      s.archived = true;
      s.state = 'Closed';
      if (current === id) {
        current = '';
      }
      notice('Task archived · Conversation saved');
      break;
    case 'archiveSession':
      if (!s.archived) {
        return sheet('Archive for everyone?', `<p>Keep the saved conversation. No task files will be removed.</p>` + btn('archiveNow:' + id, 'Archive session', 'primary'));
      }
      s.archived = false;
      break;
    case 'archiveNow':
      s.archived = true;
      s.state = 'Closed';
      if (current === id) {
        current = '';
      }
      break;
    case 'unarchive':
      s.archived = false;
      return openSession(s);
    case 'lock':
      locked = !locked;
      getSession(current).locked = locked;
      notice(locked ? 'Locked here' : 'Unlocked');
      break;
    case 'unpark':
      s.state = s.was || 'Waiting';
      break;
    case 'pause':
      s.was = s.state;
      s.state = 'Parked';
      if (current === id) {
        current = next()?.id ?? '';
        locked = !!getSession(current)?.locked;
      }
      break;
    case 'detach':
      s.state = 'Closed';
      if (current === id) {
        current = '';
      }
      break;
    case 'inactive':
      return sheet(
        'Archive inactive sessions?',
        `<p>${sessions.filter((a) => a.state === 'Closed' && !a.archived).length} inactive sessions in loaded history. Open conversations are not affected.</p>` +
          btn('inactiveNow', 'Archive inactive', 'primary'),
      );
    case 'inactiveNow':
      sessions.filter((a) => a.state === 'Closed').forEach((a) => (a.archived = true));
      break;
    case 'archives':
      archives = !archives;
      if (previous === 'find') {
        stack.pop();
        activeDialog = 'find';
        return find('find', true);
      }
      break;
    case 'archivePrimary':
      p.archived = !p.archived;
      notice(p.archived ? 'Primary hidden. Show archived to restore.' : 'Workspace restored');
      break;
    case 'favorite':
      p.fav = !p.fav;
      break;
    case 'tags':
      return sheet('Tags', form('tags:' + id, `<input name="tags" autofocus value="${p.tags.join(', ')}">`, 'Save'));
    case 'workspace':
      return sheet(
        'Create workspace',
        form(
          'workspace',
          '<label>Type<select name="kind"><option value="repo">Repository</option><option value="persona">Persona</option><option value="hub">Hub</option><option value="team">Team</option></select></label><label>Name<input name="name" autofocus required></label><label>Create in<select><option>~/repos</option><option>~/repos/people</option></select></label><details><summary>Instructions & members</summary><textarea placeholder="Vision or persona"></textarea><label><input type="checkbox"> Pimote</label><label><input type="checkbox"> Designer</label></details>',
          'Create & start session',
        ),
      );
    case 'external':
      notice('Preview only · Opens the existing tool in Pimote');
      activeDialog = previous;
      stack.pop();
      return;
  }
  dismiss();
  render();
  if (key === 'filter') {
    $('main').scrollTop = 0;
  }
  if (key === 'expand' && expanded) {
    $('#r-' + id)?.scrollIntoView({ block: 'nearest' });
  }
}
function submit(event) {
  event.preventDefault();
  const f = event.target;
  const [key, id] = f.dataset.form.split(':');
  const values = Object.fromEntries(new FormData(f));
  const name = escapeText((values.name ?? values.text ?? '').trim());
  if (!name && key !== 'restore' && key !== 'tags') {
    return;
  }
  if (key === 'task') {
    const task = { id: 't' + tasks.length, owner: id, name, age: 'now', base: values.base, shared: values.web === 'Shared' };
    tasks.unshift(task);
    owner = '';
    tab = 'Active';
    expanded = task.id;
    start(task.id);
    scroll = 0;
    return;
  }
  if (key === 'workspace') {
    const w = { id: 'p' + primaries.length, name, kind: values.kind, info: 'New workspace', tags: [] };
    primaries.unshift(w);
    return start(w.id);
  }
  if (key === 'restore') {
    Object.assign(getTask(id), { archived: false, ready: false });
    return jump(id);
  }
  if (key === 'manager') {
    managerDraft = '';
    return start('manager', name);
  }
  if (key === 'rename') {
    getSession(id).name = name;
  }
  if (key === 'tags') {
    getPrimary(id).tags = escapeText(values.tags)
      .split(',')
      .map((a) => a.trim())
      .filter(Boolean);
  }
  if (key === 'reply') {
    const s = getSession(current);
    s.state = 'Working';
    s.reply = name;
    if (auto && !locked && next()) {
      notice('Delivered · Opened next session');
      return openSession(next());
    }
    notice('Delivered');
  }
  dismiss();
  render();
}
$('#frame').addEventListener('contextmenu', (event) => {
  const row = event.target.closest('.qrow');
  if (row) {
    event.preventDefault();
    row.querySelector('.glyph').click();
  }
});
$('#frame').addEventListener('click', (event) => {
  if (event.target.closest('.finder') && !event.target.closest('button')) {
    $('#homeQuery').focus();
  }
  const target = event.target.closest('[data-act]');
  if (target) {
    if (target.matches('.moreActions')) {
      highlight = hits().indexOf(target.previousElementSibling);
    }
    if (target.matches('#workspaceActions button')) {
      highlight = [...target.parentElement.children].indexOf(target);
    }
    if (target.closest('.rotationSheet footer')) {
      const same = activeDialog === target.dataset.act;
      dismiss();
      if (same) {
        return;
      }
    }
    act(target.dataset.act, false, target);
  } else if (event.target.matches('.shade')) {
    dismiss();
  }
});
$('#frame').addEventListener('submit', submit);
$('#frame').addEventListener('input', (event) => {
  const el = event.target;
  if (el.id === 'homeQuery') {
    return updateHome(el.value);
  }
  if (el.id === 'query') {
    search = el.value;
    highlight = -1;
    $('#results').scrollTop = 0;
    results();
  }
  if (el.name === 'base') {
    $('#baseHelp').textContent = el.value ? 'Committed changes only. Later changes won’t sync.' : 'A separate checkout. Original files stay in place.';
  }
  if (el.name === 'revision') {
    const custom = $('[name=custom]');
    custom.hidden = el.selectedIndex !== 3;
    custom.required = !custom.hidden;
  }
  if (activeDialog === 'manager' && el.name === 'text') {
    managerDraft = escapeText(el.value);
  }
});
document.addEventListener('keydown', (event) => {
  if ($('#guide').open) {
    return;
  }
  const k = event.key;
  const railRow = event.target.closest('.railbody .qrow');
  if (railRow && k === 'F10' && event.shiftKey) {
    event.preventDefault();
    railRow.querySelector('.glyph').click();
    return;
  }
  if (railRow && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(k)) {
    event.preventDefault();
    const rows = [...document.querySelectorAll('.railbody .qrow')];
    const i = k === 'Home' ? 0 : k === 'End' ? rows.length - 1 : rows.indexOf(railRow) + (k === 'ArrowDown' ? 1 : -1);
    rows[i]?.querySelector('.go').focus();
    return;
  }
  if (menuTrigger && (k === 'Escape' || k === 'Tab')) {
    closeMenu(true);
    if (k === 'Escape') {
      event.preventDefault();
    }
    return;
  }
  if ((event.ctrlKey || event.metaKey) && ['k', '/'].includes(k.toLowerCase())) {
    event.preventDefault();
    const command = k === '/' ? 'manager' : 'find';
    if (activeDialog === command) {
      dismiss();
    } else {
      act(command);
    }
    return;
  }
  if (!activeDialog && !current && !event.isComposing) {
    if (event.target.id === 'homeQuery') {
      return homeKeys(event);
    }
    if (k === '/' && !event.ctrlKey && !event.altKey && !event.metaKey && !event.target.matches('input,textarea,select,[contenteditable]')) {
      event.preventDefault();
      $('#homeQuery').focus();
      return;
    }
  }
  if (k === 'Escape' && activeDialog) {
    event.preventDefault();
    back();
  }
  if (activeDialog === 'manager' && event.target.name === 'text' && k === 'Enter' && !event.shiftKey) {
    event.preventDefault();
    event.target.form.requestSubmit();
  }
  if (event.isComposing) {
    return;
  }
  if (event.target.matches('#workspaceActions button')) {
    const choices = [...event.target.parentElement.children];
    if (k === 'ArrowLeft') {
      event.preventDefault();
      back();
    } else if (k === 'ArrowUp' || k === 'ArrowDown') {
      event.preventDefault();
      choices[(choices.indexOf(event.target) + (k === 'ArrowUp' ? -1 : 1) + choices.length) % choices.length].focus();
    }
  }
  if (event.target.id === 'query') {
    if (['ArrowUp', 'ArrowDown'].includes(k)) {
      event.preventDefault();
      selectHit(k === 'ArrowUp' ? -1 : 1);
    }
    const hit = hits()[Math.max(0, highlight)];
    if (k === 'Enter') {
      event.preventDefault();
      hit?.click();
    }
    if (k === 'ArrowRight' && !event.shiftKey && (highlight >= 0 || event.target.selectionStart === search.length) && hit?.parentElement.matches('.workspaceHit')) {
      event.preventDefault();
      hit.nextElementSibling.click();
    }
  }
});
$('#size').onclick = () => {
  $('#size').textContent = $('#frame').classList.toggle('compact') ? 'Desktop layout' : 'Phone layout';
};
$('#notes').onclick = () => $('#guide').showModal();
$('#reset').onclick = () => location.reload();
render();
