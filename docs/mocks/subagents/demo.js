const frame = document.querySelector('#frame');
const preview = document.querySelector('#preview');
const notes = document.querySelector('#notes');
const toast = document.querySelector('#toast');
const rootTitle = 'Prepare v0.19 release';
const root = { id: 'root', task: rootTitle, reply: 'The package and release notes are nearly ready. I’m waiting for the browser checks and looking into the macOS build failure.' };
const sample = [
  {
    id: 'verify',
    state: 'waiting',
    waits: 'browser',
    task: 'Check the sign-in flow',
    activity: 'Waiting for browser to finish the end-to-end checks.',
    reply: 'Keyboard navigation looks good. I’m waiting on the browser run before I sign off.',
    cost: 2.42,
    context: 42,
    turns: 14,
  },
  {
    id: 'browser',
    parent: 'verify',
    state: 'running',
    task: 'Test sign-in on mobile',
    activity: 'npx playwright test sign-in --project=mobile',
    reply: 'The iPhone run passed. I’m checking Android with a fresh profile now.',
    cost: 1.18,
    context: 73,
    turns: 9,
  },
  {
    id: 'a11y',
    parent: 'verify',
    state: 'idle',
    held: true,
    resultReady: true,
    task: 'Review keyboard navigation',
    activity: 'npm run test -- focus-ring.test.ts',
    reply: 'All 12 keyboard checks passed. Focus returns to Sign in when the dialog closes, and Escape dismisses it.',
    cost: 0.86,
    context: 32,
    turns: 6,
  },
  {
    id: 'package',
    state: 'running',
    task: 'Build the npm package',
    activity: 'npm pack --dry-run',
    reply: 'I’ve built both packages. I’m checking the file list before publishing.',
    cost: 3.76,
    context: 52,
    turns: 18,
  },
  {
    id: 'macos',
    state: 'error',
    task: 'Verify the macOS installer',
    activity: 'Missing signing identity.',
    reply: 'The build stopped at code signing. No signing identity was found in the keychain.',
    cost: 0.41,
    context: 18,
    turns: 4,
  },
  {
    id: 'changelog',
    state: 'idle',
    task: 'Draft the release notes',
    activity: 'git log v0.18.3..HEAD --oneline',
    reply: 'The release notes are ready, with separate sections for fixes and new features.',
    cost: 0.67,
    context: 25,
    turns: 5,
  },
  {
    id: 'docs',
    state: 'idle',
    task: 'Update installation instructions',
    activity: 'git diff README.md',
    reply: 'I updated the install commands and checked them against the package names.',
    cost: 0.32,
    context: 12,
    turns: 3,
  },
];
const states = {
  running: ['Running', 'activity'],
  waiting: ['Waiting', 'clock-3'],
  held: ['Result held', 'inbox'],
  error: ['Error', 'circle-alert'],
  idle: ['Idle', 'circle-dashed'],
  stopped: ['Stopped', 'circle-stop'],
};
const icon = (name) => `<svg aria-hidden="true"><use href="icons.svg#${name}"/></svg>`;
const button = (action, label, glyph, cls = '', attrs = '') => `<button data-action="${action}" class="${cls}" ${attrs}>${glyph ? icon(glyph) : ''}${label}</button>`;
const tool = (action, label, glyph, cls = '') => button(action, '', glyph, `icon ${cls}`, `aria-label="${label}" title="${label}"`);
const tab = (action, label, glyph, active) => button(action, label, glyph, '', `aria-pressed="${active}"`);
let mobile = innerWidth < 680;
let live = mobile;
let expanded = !mobile;
let byStatus = false;
let nodes, selected, chat, panel, confirmAction, collapsed;
let timer;
let team, posts, drafts;
const boards = {
  root: [
    ['parent', '10:12', 'Let’s check the release candidates before we publish. @verify, please cover mobile sign-in and keyboard navigation.'],
    ['verify', '10:14', 'The desktop checks passed. I’ve split out the mobile run and the keyboard review.'],
    ['changelog', '10:16', 'Release notes are ready. I’ve put the new sign-in flow first.'],
    ['docs', '10:18', 'Installation instructions now match the package names.'],
    ['package', '10:21', 'Both builds are ready. I’m checking the tarball contents now.'],
    ['macos', '10:23', 'I can’t find a signing identity in the keychain. The installer build is blocked.'],
    ['parent', '10:24', '@package, hold off on publishing until we resolve signing.'],
  ],
  verify: [
    ['parent', '10:14', '@browser, check mobile sign-in. @a11y, review keyboard navigation in the new dialog.'],
    ['browser', '10:17', 'The iPhone run passed. I’m starting the Android run with a fresh profile.'],
    ['a11y', '10:18', 'I’ll check Escape and focus return too.'],
  ],
};
function reset() {
  nodes = structuredClone(sample);
  selected = 'a11y';
  chat = 'root';
  panel = 'agents';
  confirmAction = '';
  collapsed = new Set();
  team = 'root';
  posts = structuredClone(boards);
  drafts = { root: '', verify: '' };
}
const get = (id) => nodes.find((n) => n.id === id) ?? root;
const parent = (n) => n.parent || 'root';
const path = (n) => (n.parent ? `${n.parent}/${n.id}` : n.id);
const active = (n) => ['running', 'waiting'].includes(n.state);
const pending = (n) => n.held && n.resultReady;
const needsHelp = (n) => n.state === 'error' || pending(n);
const children = (n) => nodes.filter((other) => parent(other) === n.id);
const split = () => !mobile && live;
const viewingChat = () => !live && !expanded;
function status(n) {
  const key = pending(n) ? 'held' : n.state;
  const [label, glyph] = states[key];
  return `<span class="state ${key}">${icon(glyph)}${label}</span>`;
}
function notify(message) {
  clearTimeout(timer);
  toast.textContent = message;
  timer = setTimeout(() => (toast.textContent = ''), 2600);
}
function toolbar() {
  preview.innerHTML = `<strong>Subagents <span>/ Prototype</span></strong>
    <div class="switch">${tab('desktop', 'Desktop', 'monitor', !mobile)}${tab('mobile', 'Mobile', 'smartphone', mobile)}</div>
    <div class="switch">${tab('pane', 'Right pane', 'panel-right', viewingChat())}${mobile ? '' : tab('max', 'Maximized', 'expand', expanded)}${tab('live', 'Live overview', 'layout-dashboard', live)}</div>
    <div class="tools">${button('notes', 'Design notes', 'circle-help')}${tool('reset', 'Reset sample data', 'rotate-ccw')}</div>`;
}
function row(n) {
  const kids = children(n);
  const open = selected === n.id;
  const folded = collapsed.has(n.id);
  const nested = kids.length && !byStatus;
  const viewing = viewingChat() && chat === n.id;
  const held = kids.filter(pending).length;
  const errors = kids.filter((child) => child.state === 'error').length;
  let detail = n.task;
  if (n.state === 'waiting' && n.waits) {
    detail = `Waiting on ${n.waits}`;
  }
  if (n.state === 'error') {
    detail = n.activity;
  }
  if (nested && folded) {
    detail = [`${kids.length} ${kids.length === 1 ? 'subagent' : 'subagents'}`, held && `${held} held`, errors && `${errors} ${errors === 1 ? 'error' : 'errors'}`]
      .filter(Boolean)
      .join(' · ');
  }
  if (n.held && !pending(n)) {
    detail = `Holding results · ${detail}`;
  }
  const info = byStatus && n.parent ? `<span class="ancestor">${n.parent} / </span>` : '';
  return `<li>
    <div class="row ${open ? 'picked' : ''}" data-row="${n.id}">
      ${nested ? tool('fold:' + n.id, `${folded ? 'Expand' : 'Collapse'} ${n.id} team`, folded ? 'square-plus' : 'square-minus', 'fold') : ''}
      <button class="summary" data-action="inspect:${n.id}" aria-label="Inspect ${path(n)}" aria-description="${states[pending(n) ? 'held' : n.state][0]}. ${detail}" ${split() ? `aria-pressed="${open}"` : `aria-expanded="${open}"`}>
        <span class="line"><b>${info}${n.id}</b>${split() ? '' : icon(open ? 'chevron-up' : 'chevron-down')}</span>
        <span class="desc" title="${detail}">${detail}</span>
        ${status(n)}
      </button>
      ${viewing ? `<span class="viewing">Viewing</span>` : button('chat:' + n.id, 'Chat', 'message-square-text', 'chat-link', `aria-label="Open ${n.id} chat"`)}
      ${open && !split() ? inspector(n) : ''}
    </div>
    ${nested && !folded ? `<ul>${kids.map(row).join('')}</ul>` : ''}
  </li>`;
}
function roster() {
  const groups = [
    ['Held results & errors', nodes.filter(needsHelp)],
    ['Active', nodes.filter(active)],
    ['Inactive', nodes.filter((n) => !active(n) && !needsHelp(n))],
  ];
  const list = byStatus
    ? groups.map(([title, items]) => (items.length ? `<h4>${title} <span>${items.length}</span></h4><ul>${items.map(row).join('')}</ul>` : '')).join('')
    : `<ul class="tree">${children(root).map(row).join('')}</ul>`;
  return `<section class="roster">
    <div class="switch mode">${tab('tree', 'Tree', 'network', !byStatus)}${tab('status', 'By status', 'list-filter', byStatus)}</div>
    <div class="list">${list || '<p>No subagents left in this session.</p>'}</div>
  </section>`;
}
function usage(n) {
  return `<details class="usage"><summary><span>Usage</span><b>$${n.cost.toFixed(2)}</b> · ${n.turns} turns ${icon('chevron-down')}</summary>
    <dl><dt>Input</dt><dd>${n.turns * 4}.2k tokens</dd><dt>Output</dt><dd>${n.turns}.6k tokens</dd><dt>Cache read</dt><dd>${n.turns * 11}.8k tokens</dd></dl></details>
    <div class="meter">Context <span><i style="width:${n.context}%"></i></span><b>${n.context}%</b></div>
    <dl><dt>Model</dt><dd>${n.id === 'browser' ? 'Sonnet 4.6' : 'GPT-6.3 Astra'} · High</dd><dt>Directory</dt><dd>~/repos/pimote</dd></dl>`;
}
function inspector(n) {
  const p = parent(n);
  const wide = split();
  const activity = `<h5>${n.state === 'error' ? 'Last error' : 'Last activity'}</h5><code class="${n.state}">${n.activity}</code>`;
  const release = n.held ? button('hold:' + n.id, pending(n) ? `Release to ${p}` : 'Release hold', 'inbox', 'primary') : '';
  const hold = !n.held && n.state !== 'error' ? button('hold:' + n.id, 'Hold results', 'hand', 'outline') : '';
  const interrupt = active(n) ? button('interrupt:' + n.id, 'Interrupt', 'octagon-x', 'outline danger') : '';
  const hint = pending(n)
    ? `Not yet sent to <b>${p}</b>`
    : n.held
      ? 'Future results stay here until you release them. Work can continue.'
      : hold
        ? `Hold results to review them before they reach ${p === 'root' ? 'the root session' : `<b>${p}</b>`}. Work continues.`
        : '';
  const waits = n.waits && n.state === 'waiting' ? `<div class="wait">Waiting on ${button('jump:' + n.waits, n.waits + icon('arrow-up-right'), null, 'link')}</div>` : '';
  return `<section class="inspector" aria-label="${n.id} details">
    ${wide ? `<div class="detail-head"><h2>${n.id}</h2>${status(n)}${button('chat:' + n.id, 'Open chat', 'message-square-text', 'outline')}</div>` : ''}
    ${wide || n.waits || n.state === 'error' || (n.held && !pending(n)) || (!byStatus && collapsed.has(n.id)) ? `<p class="assignment">${n.task}</p>` : ''}
    ${wide ? `<div class="parent">${icon('corner-down-right')}Assigned by ${button(p === 'root' ? 'chat:root' : 'jump:' + p, p === 'root' ? 'root session' : p, null, 'link')}</div>` : ''}
    ${waits}
    ${hint ? `<div class="control ${n.held ? 'holding' : ''}">${pending(n) ? `<div class="result">${n.reply}</div>` : ''}<p>${hint}</p><div class="actions">${release}${hold}${interrupt}</div></div>` : ''}
    ${wide ? activity + usage(n) : `<details class="more"><summary>Details · $${n.cost.toFixed(2)} · ${n.context}% context ${icon('chevron-down')}</summary>${activity}${usage(n)}</details>`}
    <div class="utilities">${button('copy:' + n.id, 'Copy session ID', 'copy')}${viewingChat() && chat === n.id ? button('chat:root', 'Close view', 'panel-right-close') : ''}${n.state !== 'error' ? button('remove:' + n.id, 'Remove', 'trash-2', 'danger') : ''}</div>
  </section>`;
}
function teamHeader() {
  if (expanded) {
    return `<header class="live-head">${icon('network')}<h2>Agents <span>${nodes.length}</span></h2>${tool('expand', 'Restore right pane', 'minimize-2')}</header>`;
  }
  return `<header class="team-head">${mobile ? tool('close', 'Back to chat', 'arrow-left') : ''}
    ${tab('board', 'Team board', 'messages-square', panel === 'board')}${tab('agents', `Agents <span>${nodes.length}</span>`, 'network', panel === 'agents')}
    ${mobile ? '' : `<div class="tools">${tool('expand', 'Maximize pane', 'expand')}${tool('close', 'Close pane', 'x')}</div>`}
  </header>`;
}
function agents() {
  const wide = split();
  const current = get(selected);
  const title = live
    ? `<header class="live-head">${mobile ? tool('close', 'Back to Live', 'arrow-left') : icon('network')}<h2>All subagents <span>${nodes.length}</span></h2>${!mobile ? tool('close', 'Back to Live', 'x') : ''}</header>`
    : teamHeader();
  const session = `<div class="root"><b>${rootTitle}</b>${!live && chat === 'root' ? '<span class="viewing">Viewing root</span>' : button('chat:root', 'Root chat', 'message-square-text', 'chat-link')}</div>`;
  return `<aside class="${wide ? 'split' : ''}">${title}${expanded ? '' : session}<div class="body">${roster()}${wide && current !== root ? inspector(current) : ''}</div></aside>`;
}
function chatView() {
  const current = get(chat);
  return `<section class="chat">
    <header>${current === root ? icon('git-branch') : tool('chat:root', 'Return to root chat', 'arrow-left')}<b>${chat === 'root' ? rootTitle : path(current)}</b>${button('agents', `Agents ${nodes.length}`, 'network', 'outline')}</header>
    <div class="thread">
      <div class="person">You</div><p>${current === root ? 'Check the new sign-in flow, build the packages and draft the release notes. Flag anything that could block the release.' : current.task}</p>
      <div class="person">${icon('bot')}${chat === 'root' ? 'Pimote' : chat}</div><p>${current.reply}</p>
      ${
        current === root
          ? `<div class="delegation"><strong>${icon('network')}Subagents</strong>${children(root)
              .map((n) => button('chat:' + n.id, `<b>${n.id}</b>${status(n)}${icon('chevron-right')}`))
              .join('')}</div>`
          : `<code>${current.activity}</code>`
      }
    </div>
    <div class="composer">Message ${chat === 'root' ? 'Pimote' : chat}… ${icon('arrow-up')}</div>
  </section>`;
}
function board() {
  const tag = expanded ? 'section' : 'aside';
  const label = team === 'root' ? 'Root team' : 'verify team';
  const header = expanded
    ? `<header class="live-head">${icon('messages-square')}<h2>Team board</h2><span class="session-title">${rootTitle}</span>${button('chat:root', 'Root chat', 'message-square-text', 'chat-link')}</header>`
    : teamHeader();
  const members = children(get(team)).map((n) => n.id);
  const picker = `<select aria-label="Switch team"><option value="root">Root team</option>${children(get('verify')).length && get('verify') !== root ? `<option value="verify" ${team === 'verify' ? 'selected' : ''}>verify team</option>` : ''}</select>`;
  return `<${tag} class="board">${header}
    <div class="board-bar">${picker}<span>${members.length + 1} members</span></div>
    <div class="posts" role="log" aria-label="${label} posts">
      ${posts[team].map(([author, time]) => `<article><div class="person"><span class="avatar ${author}">${author[0].toUpperCase()}</span><b>${author}</b><time>${time}</time></div><p></p></article>`).join('')}
    </div>
    <div class="compose">
      <textarea rows="2" placeholder="Message ${label}…" aria-label="Message ${label}"></textarea>
      <div class="board-actions"><div class="mentions">${['all', 'parent', ...members].map((name) => button('mention:' + name, '@' + name)).join('')}</div>
        ${button('post', expanded ? 'Post to ' + label : 'Post', 'arrow-up', 'primary', 'title="Post (Ctrl or ⌘ + Enter)"')}</div>
    </div>
  </${tag}>`;
}
function fillBoard(scroll) {
  const log = frame.querySelector('.posts');
  if (!log) {
    return;
  }
  log.querySelectorAll('p').forEach((p, index) => {
    for (const part of posts[team][index][2].split(/(@[\w.-]+)/g)) {
      if (part.startsWith('@')) {
        const mention = document.createElement('mark');
        mention.textContent = part;
        p.append(mention);
      } else {
        p.append(part);
      }
    }
  });
  const input = frame.querySelector('textarea');
  const post = frame.querySelector('[data-action="post"]');
  input.value = drafts[team];
  input.oninput = () => {
    drafts[team] = input.value;
    post.disabled = !input.value.trim();
  };
  input.oninput();
  input.onkeydown = (event) => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !event.isComposing) {
      event.preventDefault();
      post.click();
    }
  };
  frame.querySelector('.board-bar select').onchange = (event) => {
    team = event.target.value;
    render('team');
    frame.querySelector('.board-bar select').focus();
  };
  log.scrollTop = scroll ?? log.scrollHeight;
}
function dashboard() {
  return `<section class="dashboard"><header>${icon('circle-check')}<b>You’re caught up</b> · 2 sessions</header><div class="cards">
    ${[rootTitle, 'Workspace shortcuts'].map((title, i) => `<article><header><b>${title}</b>${i ? '' : button('agents', `All ${nodes.length} subagents`, 'network', 'outline')}</header><p>${i ? 'Make recently used folders easier to find.' : 'Check the new sign-in flow, build packages and draft release notes.'}</p><div class="person">${icon('bot')}Pimote</div><p>${i ? 'I’m checking how the workspace list handles missing folders.' : root.reply}</p></article>`).join('')}
  </div></section>`;
}
function confirmation() {
  const [action, id] = confirmAction.split(':');
  const remove = action === 'remove';
  const verb = remove ? 'Remove' : 'Interrupt';
  return `<div class="shade"><div class="confirm" role="alertdialog"><h3>${verb} ${id}?</h3><p>${remove ? 'This stops the subagent and removes it from the live session. Its saved chat can be resurrected from the subagent card.' : 'This stops the current work. The subagent stays in the team and you can continue in its chat.'}</p><div class="actions">${button('cancel', 'Cancel', null, 'outline')}${button('confirm', verb, null, 'solid-danger')}</div></div></div>`;
}
function size() {
  const width = mobile ? Math.min(398, innerWidth) : Math.max(960, expanded ? innerWidth : Math.min(1250, innerWidth - 48));
  const scale = Math.min(1, innerWidth / width);
  const available = document.querySelector('#viewport').clientHeight;
  const pad = innerWidth < 680 || available < 660 ? 0 : 38;
  frame.style.width = width + 'px';
  frame.style.zoom = scale;
  const height = expanded && scale === 1 ? available : Math.min(mobile ? 850 : 840, (available - pad) / scale);
  frame.style.height = Math.max(440, height) + 'px';
}
function render(focus) {
  const scroll = focus === 'reset' ? 0 : frame.querySelector('.list')?.scrollTop || 0;
  const boardScroll = ['team', 'post', 'reset'].includes(focus) ? undefined : frame.querySelector('.posts')?.scrollTop;
  const wide = split();
  if (wide && !selected) {
    selected = nodes[0]?.id;
  }
  toolbar();
  frame.className = [mobile ? 'mobile' : 'desktop', live ? 'live' : 'pane', expanded ? 'expanded' : ''].join(' ');
  const surface = expanded || panel === 'agents' ? agents() : panel === 'board' ? board() : '';
  const main = expanded ? board() : live ? dashboard() : chatView();
  frame.innerHTML = main + (surface && live ? `<div class="shade">${surface}</div>` : surface) + (confirmAction ? confirmation() : '');
  if (surface && live) {
    frame.firstElementChild.inert = true;
  }
  if (confirmAction) {
    for (const child of frame.children) {
      child.inert = child !== frame.lastElementChild;
    }
  }
  size();
  fillBoard(boardScroll);
  const list = frame.querySelector('.list');
  if (list) {
    list.scrollTop = scroll;
  }
  if (focus) {
    document.querySelector(`[data-action="${focus}"]`)?.focus({ preventScroll: true });
  }
  if (confirmAction) {
    frame.querySelector('[data-action="cancel"]').focus();
  } else if (selected && (expanded || panel === 'agents') && !['team', 'post'].includes(focus)) {
    const row = frame.querySelector(`[data-row="${selected}"]`);
    row?.scrollIntoView({ block: 'nearest' });
  }
}
function applyConfirmation() {
  const [action, id] = confirmAction.split(':');
  const n = get(id);
  if (action === 'remove') {
    nodes = nodes.filter((other) => other !== n);
    for (const child of children(n)) {
      delete child.parent;
    }
    if (chat === id) {
      chat = 'root';
    }
    selected = nodes[0]?.id;
    if (get(team) === root || !children(get(team)).length) {
      team = 'root';
    }
  } else {
    n.state = 'stopped';
    n.activity = 'Interrupted by you.';
  }
  for (const other of nodes) {
    if (other.waits === id) {
      other.state = 'running';
      delete other.waits;
      other.activity = 'Reviewing the available results.';
    }
  }
  notify(`${id} ${action === 'remove' ? 'removed' : 'interrupted'}`);
  confirmAction = '';
}
async function act(key) {
  const [action, id] = key.split(':');
  const n = get(id);
  switch (action) {
    case 'desktop':
    case 'mobile':
      mobile = action === 'mobile';
      if (mobile) {
        expanded = false;
      }
      break;
    case 'pane':
    case 'max':
    case 'live':
      live = action === 'live';
      panel = 'agents';
      expanded = action === 'max';
      break;
    case 'reset':
      reset();
      byStatus = false;
      toast.textContent = '';
      break;
    case 'notes':
      notes.showModal();
      return;
    case 'dismiss':
      notes.close();
      return;
    case 'tree':
    case 'status':
      byStatus = action === 'status';
      collapsed.clear();
      break;
    case 'mention': {
      const input = frame.querySelector('textarea');
      const prefix = input.selectionStart && !/\s/.test(input.value[input.selectionStart - 1]) ? ' ' : '';
      input.setRangeText(prefix + '@' + id + ' ', input.selectionStart, input.selectionEnd, 'end');
      input.oninput();
      input.focus();
      return;
    }
    case 'post':
      posts[team].push(['You', 'Now', drafts[team].trim()]);
      drafts[team] = '';
      render('post');
      frame.querySelector('textarea').focus();
      return;
    case 'board':
    case 'agents':
      panel = action;
      break;
    case 'close':
      if (expanded) {
        expanded = false;
      } else {
        panel = '';
      }
      break;
    case 'expand':
      expanded = !expanded;
      break;
    case 'chat':
      chat = id;
      if (live || mobile) {
        panel = '';
      }
      live = false;
      expanded = false;
      break;
    case 'fold':
      if (collapsed.has(id)) {
        collapsed.delete(id);
      } else {
        collapsed.add(id);
        if (get(selected).parent === id) {
          selected = split() ? id : null;
        }
      }
      break;
    case 'inspect':
    case 'jump':
      selected = action === 'inspect' && selected === id && !split() ? null : id;
      collapsed.delete(parent(n));
      break;
    case 'hold': {
      const ready = pending(n);
      n.held = !n.held;
      n.resultReady = false;
      notify(n.held ? `Holding results from ${id}` : ready ? `Result sent to ${parent(n)}` : `Hold released for ${id}`);
      break;
    }
    case 'copy':
      try {
        await navigator.clipboard.writeText('demo-' + path(n));
        notify('Sample session ID copied');
      } catch {
        notify('Sample ID: demo-' + path(n));
      }
      return;
    case 'interrupt':
    case 'remove':
      confirmAction = key;
      break;
    case 'cancel':
      confirmAction = '';
      break;
    case 'confirm':
      applyConfirmation();
      break;
  }
  render(action === 'jump' ? 'inspect:' + id : key);
}
document.addEventListener('click', (event) => {
  const key = event.target.closest('button')?.dataset.action;
  if (confirmAction && key !== 'cancel' && key !== 'confirm' && key !== 'reset' && key) {
    return;
  }
  if (key) {
    void act(key);
  } else if (event.target.classList.contains('shade')) {
    void act(confirmAction ? 'cancel' : 'close');
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !notes.open) {
    void act(confirmAction ? 'cancel' : 'close');
  }
});
window.addEventListener('resize', size);
reset();
render();
