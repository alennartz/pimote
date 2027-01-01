const $ = (selector) => document.querySelector(selector);
const icon = (key, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${window.inboxIcons[key]}</svg>`;
let mobile = innerWidth < 680;
let byAgent = true;
let zoom = false;
let selected;
let scroll = 0;

const work = {
  direct: {
    title: 'Direct chat',
    owner: 'Architect',
    place: 'Direct chat',
    time: '6m',
    request: 'Can we retire the old session store before the next release?',
    reply: 'New sessions already use SQLite. I’ve split the remaining checks between the upgrade path and rollback.',
    children: ['upgrade', 'rollback'],
  },
  guest: {
    title: 'Restore unsent drafts',
    owner: 'Architect',
    place: 'Guest · pimote',
    time: '2m',
    request: '@architect What if two tabs both edit the same draft?',
    reply: 'A timestamp alone can lose an edit. I’m checking whether the server already tracks a revision per draft.',
  },
  team: {
    title: 'Mobile review',
    owner: 'Designer',
    place: 'Team board',
    time: '3m',
    request: '@designer Can we keep the queue visible while the keyboard is open?',
    reply: 'The queue fits above the composer on a Pixel. I’m checking the smallest iPhone in landscape.',
  },
  code: {
    title: 'Restore unsent drafts',
    owner: 'Coding',
    place: 'pimote › draft recovery',
    time: '8m',
    request: 'Keep my draft when I switch conversations or reload.',
    reply: 'Switching conversations preserves the draft now. I’m wiring up recovery after a reload.',
    children: ['reload'],
  },
  reload: {
    title: 'reload',
    owner: 'Coding',
    place: 'Restore unsent drafts',
    time: '3m',
    cost: '$0.46',
    request: 'Cover draft recovery after a hard reload.',
    reply: 'Testing a reload while the socket is disconnected.',
  },
  upgrade: {
    title: 'upgrade',
    owner: 'Architect',
    place: 'Direct chat',
    time: '4m',
    cost: '$0.38',
    request: 'Check upgrades from the last two releases.',
    reply: 'Tracing the last reader of legacy sessions.',
  },
  rollback: {
    title: 'rollback',
    owner: 'Architect',
    place: 'Direct chat',
    time: '4m',
    cost: '$0.29',
    request: 'Verify that older clients can reopen a migrated session.',
    reply: 'Restoring a pre-migration backup.',
  },
};

function identity(owner) {
  const architect = owner === 'Architect';
  return `<span class="avatar ${architect ? 'violet' : 'rose'}">${icon(architect ? 'compass' : 'pencil', 19)}</span>${owner}`;
}
function signal(label = 'Working') {
  return `<span class="signal ${label === 'Delegated' ? 'delegated' : ''}"><i></i>${label}</span>`;
}
function elapsed(time) {
  return `<span class="elapsed">${icon('clock-3', 13)}${time}</span>`;
}
function child(id) {
  const item = work[id];
  return `<button class="child" data-open="${id}" aria-label="Open ${item.owner} / ${item.title}">
    <span class="line">${icon('corner-down-right', 14)}${signal('')}<strong>${item.title}</strong><span class="amount">${item.cost}</span>${icon('arrow-up-right', 14)}</span>
    <span class="snippet">${item.reply}</span>
  </button>`;
}
function thread(id, title, meta) {
  const item = work[id];
  return `<section class="thread ${id}">
    <button class="feed" data-open="${id}" aria-label="Open ${item.owner} in ${item.title}">
      <span class="line topic">${title}${elapsed(item.time)}${icon('arrow-up-right')}</span>
      <span class="line meta">${meta} ${signal(id === 'direct' ? 'Delegated' : 'Working')}</span>
      <span class="exchange"><span class="prompt">${item.request}</span><span class="reply">${item.reply}</span></span>
      ${id === 'code' ? `<span class="stats">${icon('code-xml')} GPT-6.3 Astra <span class="context"><span></span>38%</span></span>` : ''}
    </button>
    ${item.children ? `<div class="children">${item.children.map(child).join('')}</div>` : ''}
  </section>`;
}
function panel(heading, count, ...threads) {
  return `<article class="${threads.length > 1 ? 'multi' : 'single'}">
    ${heading ? `<header class="line">${heading}<small>${count}</small></header>` : ''}${threads.join('')}
  </article>`;
}
function grid() {
  const code = thread(
    'code',
    byAgent ? '<strong>Restore unsent drafts</strong>' : `${icon('code-xml', 19)}<strong>Coding</strong>`,
    `${icon('git-branch', 14)} pimote › draft recovery <b>$2.14</b>`,
  );
  const direct = thread('direct', byAgent ? `${icon('message-circle')}<strong>Direct chat</strong>` : identity('Architect'), byAgent ? '2 subagents' : 'Direct chat · 2 subagents');
  const guest = thread('guest', byAgent ? `${icon('code-xml')}<strong>Restore unsent drafts</strong>` : identity('Architect'), byAgent ? 'Guest · pimote' : 'Guest');
  const team = thread('team', byAgent ? `${icon('users')}<strong>Mobile review</strong>` : identity('Designer'), byAgent ? 'Team board' : 'Guest · Team board');
  const pair = byAgent ? panel(identity('Architect'), '2 conversations', direct, guest) : panel(`${icon('code-xml', 19)} Restore unsent drafts`, '2 participants', code, guest);
  const top = byAgent ? panel('', '', code) : panel('', '', direct);
  const bottom = byAgent ? panel(identity('Designer'), '1 conversation', team) : panel(`${icon('users', 19)} Mobile review`, 'Team board', team);
  return `<div class="queue">${mobile ? icon('arrow-left', 19) : icon('circle-check', 17)}<strong>You’re caught up</strong><span>3 conversations · 2 Agents · 3 active subagents</span></div>
    <main>${pair}${top}${bottom}</main>`;
}
function detail() {
  const item = work[selected];
  const isChild = !!item.cost;
  const name = isChild ? item.title : item.owner;
  const heading = selected === 'direct' ? 'Architect' : item.title;
  const messages = selected === 'guest' || selected === 'code' ? [work.code, work.guest] : [item];
  return `<div class="queue"><button data-back>${icon('arrow-left')} Live overview</button>${icon('chevron-right', 14)}<strong>${heading}</strong></div>
    <main class="detail"><div><div class="line">${isChild ? `${item.owner} / ${item.place} / ${name}` : item.place.replace('Guest · ', '')}${signal(selected === 'direct' ? 'Delegated' : 'Working')}</div>
    ${messages.map((message) => `<p class="prompt">${message.request}</p><strong class="line">${isChild ? name : message.owner === 'Coding' ? 'Coding' : identity(message.owner)}</strong><p>${message.reply}</p>`).join('')}
    ${item.children ? `<div class="children">${item.children.map(child).join('')}</div>` : ''}</div></main>`;
}
function fit() {
  const w = $('#stage').clientWidth;
  const h = $('#stage').clientHeight;
  const width = mobile ? Math.min(400, Math.max(360, w)) : Math.max(w, 1060);
  const height = mobile ? Math.min(860, Math.max(h, 690)) : Math.max(h, 750);
  const scale = zoom ? 1 : Math.min(w / width, h / height, 1);
  $('#frame').style.cssText = `width:${width * scale}px;height:${height * scale}px`;
  $('#screen').style.cssText = `width:${width}px;height:${height}px;transform:scale(${scale})`;
  $('#zoom').disabled = width <= w && height <= h;
  $('#zoom').title = zoom ? 'Fit to screen' : 'Actual size';
  $('#zoom').setAttribute('aria-label', $('#zoom').title);
  $('#zoom').innerHTML = icon(zoom ? 'zoom-out' : 'zoom-in', 17);
}
function render() {
  for (const el of document.querySelectorAll('[data-mode]')) {
    el.setAttribute('aria-pressed', (el.dataset.mode === 'mobile') === mobile);
  }
  for (const el of document.querySelectorAll('[data-group]')) {
    el.setAttribute('aria-pressed', (el.dataset.group === 'agent') === byAgent);
  }
  const rail = `<aside aria-hidden="true"><img src="pimote.png" alt="" width="30" height="30">${['panel-left-open', 'layout-grid', 'phone', 'plus', 'settings', 'list-todo'].map((key) => `<span class="${key}">${icon(key, 18)}</span>`).join('')}</aside>`;
  $('#screen').className = mobile ? 'mobile' : '';
  $('#screen').innerHTML = `${mobile ? '' : rail}<div class="page">${selected ? detail() : grid()}</div>`;
  if (!selected) {
    $('main').scrollTop = scroll;
  }
  fit();
}
function back() {
  const previous = selected;
  selected = undefined;
  render();
  $(`[data-open="${previous}"]`)?.focus({ preventScroll: true });
}
document.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) {
    return;
  }
  const { mode, group, open, back: goBack } = button.dataset;
  if (goBack !== undefined) {
    return back();
  }
  if (button.id === 'zoom') {
    zoom = !zoom;
    return fit();
  }
  if (mode) {
    mobile = mode === 'mobile';
    zoom = false;
    scroll = 0;
  }
  if (group) {
    byAgent = group === 'agent';
    selected = undefined;
    scroll = 0;
  }
  if (open) {
    if (!selected) {
      scroll = $('main').scrollTop;
    }
    selected = open;
  }
  render();
  if (open) {
    $('[data-back]').focus({ preventScroll: true });
  }
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && selected) {
    back();
  }
});
window.addEventListener('resize', fit);
render();
