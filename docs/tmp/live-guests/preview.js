const $ = (selector) => document.querySelector(selector);
const all = (selector) => document.querySelectorAll(selector);
const icon = (key, size = 16) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 24 24" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" fill="none" aria-hidden="true">${window.inboxIcons[key]}</svg>`;
const people = {
  architect: { name: 'Architect', places: [0, 2] },
  designer: { name: 'Designer', places: [1, 2] },
  manager: { name: 'Manager', places: [3] },
};
const tiles = [
  [
    'Restore unsent drafts',
    'pimote › draft recovery',
    '8m',
    '$2.14',
    'Keep my draft when I switch chats or reload.',
    'Checking whether two tabs can overwrite the same draft.',
    38,
  ],
  ['Compact work queue', 'pimote › mobile navigation', '3m', '$0.63', 'Keep the queue visible above the keyboard.', 'Testing the smallest screen in landscape.', 21],
  ['Sync across devices', 'pimote › handoff', '5m', '$1.32', 'Let me pick up on my phone where I left off.', 'Sending the cursor position alongside the draft revision.', 47],
  ['Manager', 'Direct chat', '4m', '', 'Is the next release ready to go out?', 'The migration passed. I’m waiting for both mobile checks.', 0],
];
const scenes = [
  ['architect', 0, 'Use the draft revision, not the tab’s clock.'],
  ['designer', 2, 'Restore the selection, too.'],
  ['architect', 0, '@designer Can you check a two-tab conflict?', 'designer'],
  ['architect', 2, 'The same revision works on mobile.'],
  ['designer', 1, 'We can fit the queue in one line.'],
  ['designer', 1, '@manager The keyboard fix is ready.', 'manager'],
  ['architect', 0, 'The older tab should keep a local copy.'],
  ['designer', 2, 'Show “Continue on phone” beside the draft.'],
  ['designer', 2, '@architect Both drafts survive now.', 'architect'],
  ['designer', 1, 'The touch targets still fit.'],
];
const reduced = matchMedia('(prefers-reduced-motion: reduce)');
let mobile = innerWidth < 680;
let roaming = true;
let playing = !reduced.matches;
let zoom = false;
let scale = 1;
let step = 0;
let time = 1400;
let geometry;
let selected;
const duration = 4250;
const profile = $('dialog');
const avatar = (id) => `<img class="portrait" data-id="${id}" alt="" src="${people[id].url || id + '.svg'}">`;
function positions(index) {
  const result = { architect: 0, designer: 1, manager: 3 };
  for (const [id, tile, , target] of scenes.slice(0, index + 1)) {
    if (!target) {
      result[id] = tile;
    }
  }
  return result;
}
function tileHtml([name, project, min, cost, prompt, answer, percent], i) {
  const direct = i === 3;
  const guests = Object.keys(people).filter((id) => !direct && people[id].places.includes(i));
  const pips = guests
    .map((id) => `<button class="pip ${id}" data-person="${id}" title="${people[id].name} active here" aria-label="${people[id].name} active here"><i></i></button>`)
    .join('');
  const ports = guests.map((id) => `<span id="port-${id}-${i}" class="port"></span>`).join('');
  return `<article class="${direct ? 'direct' : ''}">
    <div class="heading">${direct ? `<button data-person="manager" class="manager" aria-label="Manager profile">${avatar('manager')}</button>` : '<i class="status"></i>'}<strong>${name}</strong><small>${icon('clock-3', 13)}${min}</small>${cost ? `<b class="${cost[1] === '0' ? 'low' : ''}">${cost}</b>` : ''}</div>
    <div class="meta">${project}${pips ? `<span class="pips">${pips}</span>` : ''}</div>
    <div class="text"><p>${prompt}</p><div>${answer}</div></div>
    ${
      direct
        ? `<div class="children">${[
            ['android', 'Running the upgrade test', '$0.38'],
            ['ios', 'Checking saved drafts', '$0.27'],
          ]
            .map(([id, action, price]) => `<div><div class="heading"><i class="status"></i><strong>${id}</strong><b class="low">${price}</b></div><small>${action}</small></div>`)
            .join('')}</div>`
        : `<div class="ports">${ports}</div><footer>${icon('code-xml', 14)} GPT-6.3 Astra <span>· high</span><i style="--fill:${percent}%"></i>${percent}%</footer>`
    }
  </article>`;
}
function build() {
  $('aside').innerHTML =
    `<img src="pimote.png" width="30" alt="">${['panel-left-open', 'layout-grid', 'phone', 'plus', 'settings', 'list-todo'].map((key) => `<span class="${key}">${icon(key, 18)}</span>`).join('')}`;
  $('#identities').innerHTML = Object.entries(people)
    .map(([id, p]) => `<button class="${id}" data-person="${id}" aria-label="${p.name} profile">${avatar(id)}<span>${p.name}</span></button>`)
    .join('');
  $('#grid').innerHTML =
    tiles.map(tileHtml).join('') +
    `<div id="visitors"></div><svg id="beam" aria-hidden="true"><path fill="none" stroke-linecap="round" stroke-width="3"/><circle r="5"/></svg><div id="speech"></div>`;
  layout();
}
function layout() {
  $('#screen').className = mobile ? 'mobile' : '';
  for (const el of all('[data-mode]')) {
    el.setAttribute('aria-pressed', (el.dataset.mode === 'mobile') === mobile);
  }
  for (const el of all('[data-layout]')) {
    el.setAttribute('aria-pressed', (el.dataset.layout === 'roaming') === roaming);
  }
  const guests = [];
  for (const [id, person] of Object.entries(people)) {
    if (id === 'manager') {
      continue;
    }
    for (const tile of roaming ? ['solo'] : person.places) {
      guests.push(`<button class="visitor ${id}" data-person="${id}" data-tile="${tile}" aria-label="${person.name} activity">${avatar(id)}<span>${person.name}</span></button>`);
    }
  }
  $('#visitors').innerHTML = guests.join('');
  fit();
}
function fit() {
  const w = $('#stage').clientWidth;
  const h = $('#stage').clientHeight;
  const width = mobile ? Math.min(420, Math.max(355, w)) : Math.max(w, 990);
  const height = mobile ? Math.min(920, Math.max(h, 670)) : Math.max(h, 688);
  scale = zoom ? 1 : Math.min(w / width, h / height, 1);
  $('#frame').style.cssText = `width:${width * scale}px;height:${height * scale}px`;
  $('#screen').style.cssText = `width:${width}px;height:${height}px;transform:scale(${scale})`;
  $('#zoom').disabled = width <= w && height <= h;
  control('zoom', zoom ? 'Fit to screen' : 'Actual size', icon(zoom ? 'zoom-out' : 'zoom-in', 17));
  scene();
}
function control(id, label, svg) {
  const el = $('#' + id);
  el.setAttribute('aria-label', label);
  el.title = label;
  el.innerHTML = svg;
}
function center(el) {
  const rect = el.getBoundingClientRect();
  const root = $('#grid').getBoundingClientRect();
  return [(rect.left + rect.width / 2 - root.left) / scale, (rect.top + rect.height / 2 - root.top) / scale];
}
function anchor(id, tile) {
  return center(id === 'manager' ? $('.direct img') : $(`#port-${id}-${tile}`));
}
function scene() {
  const [speaker, tile, line, recipient] = scenes[step];
  const after = positions(step);
  const before = positions(step - 1);
  const actors = [];
  for (const el of all('.visitor')) {
    const { person: id, tile: place } = el.dataset;
    const from = anchor(id, roaming ? before[id] : place);
    const to = anchor(id, roaming ? after[id] : place);
    actors.push({ el, from, to });
    el.classList.toggle('speaking', id === speaker && (roaming || +place === tile));
  }
  const bubble = $('#speech');
  bubble.className = speaker;
  bubble.innerHTML = recipient ? `<small>${icon('users', 13)} Release · Team board</small>${line}` : line;
  const rect = all('article')[tile].getBoundingClientRect();
  const [x, y] = anchor(speaker, tile);
  const margin = mobile ? 33 : 44;
  const left = (rect.left - $('#grid').getBoundingClientRect().left) / scale;
  const flipped = tile === 2 && speaker === 'architect';
  bubble.classList.toggle('flipped', flipped);
  const available = tile === 2 ? anchor('designer', tile)[0] - anchor('architect', tile)[0] - 2 * margin : x - left - margin - 12;
  bubble.style.maxWidth = Math.min(available, mobile ? 234 : 304) + 'px';
  bubble.style.left = x + (flipped ? margin : -margin) + 'px';
  bubble.style.top = y + 'px';
  const beam = $('#beam');
  beam.style.display = recipient ? 'block' : 'none';
  let length = 0;
  let receiver;
  if (recipient) {
    const dest = after[recipient];
    const [tx, ty] = anchor(recipient, dest);
    const path = $('#beam path');
    const middleY = mobile
      ? (all('article')[Math.min(tile, dest)].getBoundingClientRect().bottom - $('#grid').getBoundingClientRect().top) / scale + 4
      : $('#grid').clientHeight / 2;
    const middleX = $('#grid').clientWidth / 2;
    const route = mobile ? `M${x} ${y} C${x} ${middleY} ${tx} ${middleY} ${tx} ${ty}` : `M${x} ${y} Q${x} ${middleY} ${middleX} ${middleY} Q${tx} ${middleY} ${tx} ${ty}`;
    path.setAttribute('d', route);
    length = path.getTotalLength();
    beam.setAttribute('class', speaker);
    receiver =
      recipient === 'manager' ? $('.direct img') : actors.find(({ el }) => el.dataset.person === recipient && (roaming || +el.dataset.tile === dest)).el.querySelector('img');
  }
  for (const img of all('.portrait')) {
    img.style.removeProperty('box-shadow');
  }
  geometry = { actors, receiver, length, bubble, beam };
  paint();
}
const clamp = (x) => Math.max(0, Math.min(1, x));
function paint() {
  const { actors, bubble, beam, length, receiver } = geometry;
  const fraction = reduced.matches ? 1 : clamp(time / 780);
  const t = fraction * fraction * (3 - 2 * fraction);
  for (const {
    el,
    from: [x, y],
    to: [u, v],
  } of actors) {
    const leap = x === u && y === v ? 0 : Math.sin(t * Math.PI);
    const dx = x + (u - x) * t - leap * (mobile ? 40 : 64);
    const dy = y + (v - y) * t - leap * (mobile ? 12 : 45);
    el.style.transform = `translate(${dx}px,${dy}px) translate(-50%,-50%) scale(${1 + 0.13 * leap}) rotate(${leap * (v > y ? 7 : -7)}deg)`;
  }
  const appear = reduced.matches ? 1 : Math.min(clamp((time - 670) / 210), clamp((duration - time) / 360));
  bubble.style.opacity = appear;
  bubble.style.transform = `translate(${bubble.classList.contains('flipped') ? 0 : -100}%,-50%) scale(${0.94 + appear * 0.06})`;
  if (receiver) {
    const flight = reduced.matches ? 1 : clamp((time - 1450) / 1050);
    const path = $('#beam path');
    const p = path.getPointAtLength(length * flight);
    const dot = $('#beam circle');
    dot.setAttribute('cx', p.x);
    dot.setAttribute('cy', p.y);
    path.style.strokeDasharray = `${length * 0.17} ${length * 2}`;
    path.style.strokeDashoffset = length * (0.17 - flight);
    beam.style.opacity = reduced.matches ? 0 : Math.min(clamp((time - 1450) / 120), clamp((2680 - time) / 160));
    const flash = reduced.matches ? 0 : Math.sin(Math.PI * clamp((time - 2360) / 850));
    receiver.style.boxShadow = flash > 0 ? `0 0 ${flash * 28}px ${flash * 6}px var(--tone)` : '';
  }
}
function changePlaying(value) {
  playing = value;
  control('play', playing ? 'Pause' : 'Play', playing ? icon('pause', 16) : '<svg width="16" height="16" viewBox="0 0 24 24"><path fill="currentColor" d="M6 3v18l15-9Z"/></svg>');
}
function advance() {
  step = (step + 1) % scenes.length;
  time = playing ? 0 : 1800;
  scene();
}
let last = 0;
function tick(now) {
  if (playing && !profile.open && !document.hidden) {
    time += Math.min(now - last, 75);
    if (time >= duration) {
      advance();
    } else {
      paint();
    }
  }
  last = now;
  requestAnimationFrame(tick);
}
function showPerson(id) {
  selected = id;
  const person = people[id];
  profile.className = id;
  profile.innerHTML = `<div class="heading">${avatar(id)}<strong>${person.name}</strong><button data-action="close" aria-label="Close">${icon('x', 18)}</button></div>
    ${person.places.map((tile) => `<div class="place"><i class="status"></i>${tile === 3 ? 'Direct chat' : tiles[tile][0]}</div>`).join('')}
    <div class="actions"><button data-action="import">${icon('arrow-up')} Import SVG</button>${person.url ? '<button data-action="reset">Reset icon</button>' : ''}</div><span role="alert"></span>`;
  if (!profile.open) {
    profile.showModal();
  }
}
function updatePortrait(id, url) {
  const person = people[id];
  if (person.url) {
    URL.revokeObjectURL(person.url);
  }
  person.url = url;
  for (const img of all(`[data-id="${id}"]`)) {
    img.src = url || id + '.svg';
  }
  if (profile.open && id === selected) {
    showPerson(id);
  }
}
$('input').addEventListener('change', async (e) => {
  const id = selected;
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) {
    return;
  }
  if (!file.name.toLowerCase().endsWith('.svg') || file.size > 512_000) {
    $('[role=alert]').textContent = 'Choose an SVG under 500 KB.';
    return;
  }
  const url = URL.createObjectURL(new Blob([file], { type: 'image/svg+xml' }));
  const image = new Image();
  image.src = url;
  try {
    await image.decode();
    updatePortrait(id, url);
  } catch {
    URL.revokeObjectURL(url);
    $('[role=alert]').textContent = 'This SVG could not be displayed.';
  }
});
document.addEventListener('click', (e) => {
  const button = e.target.closest('button');
  if (!button) {
    return;
  }
  const { mode, layout: design, person, action } = button.dataset;
  if (mode) {
    mobile = mode === 'mobile';
    zoom = false;
    layout();
  }
  if (design) {
    roaming = design === 'roaming';
    layout();
  }
  if (person) {
    showPerson(person);
  }
  if (action === 'close') {
    profile.close();
  }
  if (action === 'import') {
    $('input').click();
  }
  if (action === 'reset') {
    updatePortrait(selected);
  }
  if (button.id === 'zoom') {
    zoom = !zoom;
    fit();
  }
  if (button.id === 'play') {
    changePlaying(!playing);
  }
  if (button.id === 'next') {
    advance();
  }
});
reduced.addEventListener('change', () => {
  changePlaying(!reduced.matches);
  paint();
});
window.addEventListener('resize', fit);
build();
changePlaying(playing);
requestAnimationFrame(tick);
