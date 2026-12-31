const mainBranches = ['main', 'next', 'release'];
const apiBranches = [...mainBranches, 'billing', 'callbacks', 'delivery-v2', 'events', 'fix/retry', 'metrics', 'pagination', 'sandbox', 'webhooks'];
const members = {
  api: { key: 'api', name: 'API', branches: apiBranches },
  web: { key: 'web', name: 'Web', branches: mainBranches },
  worker: { key: 'worker', name: 'Worker', branches: mainBranches },
  designer: { key: 'designer', name: 'Designer', persona: true },
};
function layout(primary, revision) {
  const root = { key: 'root', name: primary.name, branches: mainBranches };
  if (primary.kind !== 'hub') {
    return [root];
  }
  const list = [root, members.api];
  if (revision !== 'release') {
    list.push(members.web);
  }
  if (revision === 'next') {
    list.push(members.worker);
  }
  return [...list, members.designer];
}
export function checkoutsFor(primary, task) {
  if (task.checkouts) {
    return task.checkouts;
  }
  return layout(primary, 'main').map((member) => ({
    ...member,
    ref: member.persona || (task.id === 'sync' && member.key === 'web') ? '' : 'main',
  }));
}
function inheritedRef(member, parent) {
  if (member.persona) {
    return '';
  }
  const source = parent.find((row) => row.key === member.key);
  if (!source?.ref) {
    return member.branches[0];
  }
  return { root: '7c12b82fe', api: 'e2f93fc17', web: '320a1bb72', worker: '6234b126a' }[member.key];
}
function checkoutOptions(member) {
  const options = [];
  if (member.key !== 'root') {
    options.push({ value: '', label: 'Shared', symbol: 'link', hint: 'Use the primary checkout' });
  }
  options.push({ value: member.inherited, label: member.inherited, inherited: true });
  for (const branch of member.branches) {
    if (branch !== member.inherited) {
      options.push({ value: branch, label: branch });
    }
  }
  return options;
}
function openPicker(trigger, title, options, value, icon, choose) {
  const shade = trigger.closest('.shade');
  const sheet = trigger.closest('.sheet');
  const overlay = document.createElement('div');
  overlay.className = 'pickerLayer';
  overlay.innerHTML = `<div class="checkoutPicker" role="dialog" aria-modal="true" aria-label="${title}">
    <header><h3>${title}</h3><button type="button" aria-label="Close choices">${icon('close')}</button></header>
    ${options.length > 10 ? '<div class="pickerSearch"><input type="search" placeholder="Filter choices" aria-label="Filter choices"></div>' : ''}
    <div class="pickerOptions"></div></div>`;
  const list = overlay.querySelector('.pickerOptions');
  const input = overlay.querySelector('input');
  const picker = overlay.firstElementChild;
  function render(filter = '') {
    const term = filter.trim().toLowerCase();
    let heading = false;
    list.innerHTML =
      options
        .map((option, index) => {
          if (!option.label.toLowerCase().includes(term)) {
            return '';
          }
          const selected = value === option.value;
          const showHeading = !heading && !option.symbol;
          if (showHeading) {
            heading = true;
          }
          return `${showHeading ? '<h4>Worktree from</h4>' : ''}<button type="button" data-index="${index}" aria-pressed="${selected}">
        ${icon(option.symbol ?? 'branch')}<span>${option.label}${option.inherited ? ' <em>Inherited</em>' : ''}${option.hint ? `<small>${option.hint}</small>` : ''}</span>${selected ? icon('check') : ''}</button>`;
        })
        .join('') || '<p>No matching choices.</p>';
    list.scrollTop = 0;
  }
  function place() {
    if (!overlay.isConnected) {
      return;
    }
    picker.removeAttribute('style');
    const frame = shade.getBoundingClientRect();
    if (frame.width < 768) {
      return;
    }
    const anchor = trigger.getBoundingClientRect();
    const above = anchor.top - frame.top - 16;
    const below = frame.bottom - anchor.bottom - 16;
    const flip = below < picker.offsetHeight && above > below;
    picker.style.maxHeight = `${Math.min(320, flip ? above : below)}px`;
    picker.style.left = `${Math.max(12, Math.min(anchor.right - frame.left - picker.offsetWidth, frame.width - picker.offsetWidth - 12))}px`;
    if (flip) {
      picker.style.bottom = `${frame.bottom - anchor.top + 4}px`;
    } else {
      picker.style.top = `${anchor.bottom - frame.top + 4}px`;
    }
  }
  const resize = new ResizeObserver(place);
  function close() {
    resize.disconnect();
    overlay.remove();
    sheet.inert = false;
    trigger.setAttribute('aria-expanded', 'false');
    trigger.focus({ preventScroll: true });
  }
  render();
  trigger.setAttribute('aria-expanded', 'true');
  sheet.inert = true;
  shade.append(overlay);
  place();
  resize.observe(shade);
  picker.querySelector('header button').onclick = close;
  overlay.onclick = (event) => {
    if (event.target === overlay) {
      return close();
    }
    const button = event.target.closest('[data-index]');
    if (button) {
      close();
      choose(options[button.dataset.index].value);
    }
  };
  if (input) {
    input.oninput = () => render(input.value);
  }
  overlay.onkeydown = (event) => {
    event.stopPropagation();
    if (event.isComposing) {
      return;
    }
    const keys = ['Escape', 'ArrowDown', 'ArrowUp', 'Tab'];
    if (event.target === input && event.key === 'Enter') {
      event.preventDefault();
      list.querySelector('button')?.click();
      return;
    }
    if (!keys.includes(event.key)) {
      return;
    }
    event.preventDefault();
    if (event.key === 'Escape') {
      return close();
    }
    const buttons = [...(event.key === 'Tab' ? picker.querySelectorAll('button,input') : list.querySelectorAll('button'))].filter((el) => el.getClientRects().length);
    if (!buttons.length) {
      return;
    }
    const step = event.key === 'ArrowUp' || event.shiftKey ? -1 : 1;
    const at = buttons.indexOf(event.target);
    buttons[at < 0 ? (step > 0 ? 0 : buttons.length - 1) : (at + step + buttons.length) % buttons.length].focus();
  };
  const selected = list.querySelector('[aria-pressed=true]');
  const focus = shade.clientWidth >= 768 && input ? input : (selected ?? picker.querySelector('button'));
  focus.focus({ preventScroll: true });
  selected?.scrollIntoView({ block: 'nearest' });
}

export function taskSetup({ primary, tasks, stack, sharing, icon, sheet, create }) {
  let basedOn = stack ?? '';
  let expanded = false;
  let rows = [];
  const overrides = new Map();
  const hub = primary.kind === 'hub';
  const bases = [
    { value: '', label: 'Default branches', symbol: 'branch', hint: 'Use each repository’s default branch' },
    ...tasks.map((t) => ({ value: t.id, label: `Stack on ${t.name}`, symbol: 'stack', hint: 'Start from this task’s committed changes' })),
  ];
  sheet(
    stack ? 'Stack task' : 'New task',
    `<form class="taskSetup">
    <div class="taskFields"><label>Task name<input name="name" maxlength="160" required autofocus placeholder="e.g. Saved searches"></label>
      <div><span class="startLabel">Start from</span><div class="basePicker"></div></div></div>
    <div class="taskOptions"></div>
    <div class="taskSubmit"><button class="primary" disabled>Create &amp; start conversation ${icon('arrow')}</button></div></form>`,
  );
  const form = document.querySelector('.taskSetup');
  form
    .closest('.sheet')
    .querySelector('h3')
    .insertAdjacentHTML('afterend', `<span class="taskOwner">${icon(primary.kind)}<span>${primary.name}</span></span>`);
  const name = form.elements.name;
  const submit = form.querySelector('.taskSubmit button');
  const options = form.querySelector('.taskOptions');
  const basePicker = form.querySelector('.basePicker');
  function choices() {
    const base = tasks.find((t) => t.id === basedOn);
    const parent = base ? checkoutsFor(primary, base) : [];
    const revision = overrides.get('root') ?? parent[0]?.revision ?? 'main';
    const available = layout(primary, revision);
    rows = available.map((member) => {
      const inherited = inheritedRef(member, parent);
      const override = overrides.get(member.key);
      if (override === inherited || (override && !member.branches.includes(override))) {
        overrides.delete(member.key);
      }
      return { ...member, inherited, ref: overrides.get(member.key) ?? inherited, revision };
    });
    for (const key of overrides.keys()) {
      if (!rows.some((row) => row.key === key)) {
        overrides.delete(key);
      }
    }
  }
  function field(key, label, caption, symbol) {
    return `<button class="checkoutField" type="button" data-pick="${key}" aria-label="${label}: ${caption}" aria-haspopup="dialog" aria-expanded="false">${icon(symbol)}<span>${caption}</span>${icon('down')}</button>`;
  }
  function sharedInfo(row) {
    const conversations = sharing(row);
    if (!conversations.length) {
      return '<small>No conversations</small>';
    }
    return `<details><summary>${conversations.length} conversation${conversations.length === 1 ? '' : 's'}</summary><ul>${conversations.map((title) => `<li>${title}</li>`).join('')}</ul></details>`;
  }
  function memberRow(row) {
    const changed = overrides.has(row.key);
    const annotation = changed ? '<em>Override</em>' : hub && row.key === 'root' ? '<small>Hub root</small>' : '';
    const picker = row.persona
      ? `<span class="sharedPersona">${icon('persona')}Shared persona</span>`
      : field(row.key, `${row.name} checkout`, row.ref ? `Worktree · ${row.ref}` : 'Shared', row.ref ? 'branch' : 'link');
    return `<div class="memberRow ${changed ? 'overridden' : ''}"><div><strong>${row.name}</strong>${annotation}${!row.ref && !row.persona ? sharedInfo(row) : ''}</div>${picker}</div>`;
  }
  function draw(focusKey) {
    choices();
    const visible = expanded ? rows : rows.filter((row) => overrides.has(row.key));
    const toggle = expanded ? icon('check') + 'Done' : icon('down') + (hub ? 'Customize members' : 'Choose branch');
    const help = expanded ? 'Worktrees are isolated. Shared members use the primary files.' : !visible.length ? 'Each repository gets its own worktree.' : '';
    basePicker.innerHTML = field('base', 'Start from', bases.find((item) => item.value === basedOn).label, basedOn ? 'stack' : 'branch');
    options.innerHTML = `${basedOn ? `<p>Only commits carry over.${hub ? ' Shared repositories start from their default branches.' : ''}</p>` : ''}
      <div class="memberToggle">${expanded ? `<span>${hub ? 'Members' : 'Checkout'}</span>` : ''}<button type="button" class="customize" aria-expanded="${expanded}">${toggle}</button></div>
      ${visible.length ? `<div class="memberRows">${visible.map(memberRow).join('')}</div>` : ''}
      ${hub && help ? `<p>${help}</p>` : ''}`;
    if (focusKey) {
      const next = form.querySelector(`[data-pick="${focusKey}"]`) ?? form.querySelector('.customize');
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: 'nearest' });
    }
  }
  form.onclick = (event) => {
    if (event.target.closest('.customize')) {
      expanded = !expanded;
      draw('toggle');
      return;
    }
    const trigger = event.target.closest('[data-pick]');
    if (!trigger) {
      return;
    }
    const key = trigger.dataset.pick;
    const member = rows.find((row) => row.key === key);
    if (key === 'base') {
      openPicker(trigger, 'Start from', bases, basedOn, icon, (value) => {
        basedOn = value;
        draw(key);
      });
    } else {
      openPicker(trigger, `${member.name} checkout`, checkoutOptions(member), member.ref, icon, (value) => {
        if (value === member.inherited) {
          overrides.delete(key);
        } else {
          overrides.set(key, value);
        }
        draw(key);
      });
    }
  };
  name.oninput = () => {
    submit.disabled = !name.value.trim();
  };
  form.onsubmit = (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (name.value.trim()) {
      create(name.value.trim(), basedOn, rows);
    }
  };
  draw();
}
