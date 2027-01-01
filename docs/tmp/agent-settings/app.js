const $ = (selector) => document.querySelector(selector);
const all = 'All Agents';
const colors = ['var(--active)', '#e7b16d', '#94bfff', '#c5a3fa', '#6acaa9'];
const saved = {
  [all]: { 'subagents.concurrent': '4', 'dream.idle': 20 },
  Manager: { 'subagents.concurrent': '8' },
  Architect: { model: 'GPT-6 Luna · Max', 'context.verbatimExchanges': 3 },
  Designer: { model: 'GPT-6 Luna · Medium', 'dream.enabled': false, 'subagents.concurrent': '2' },
  'Product manager': {},
};
const scopes = Object.keys(saved);
const drafts = structuredClone(saved);
const models = ['GPT-6 Luna · Low', 'GPT-6 Luna · Medium', 'GPT-6 Luna · High', 'GPT-6 Luna · Max', 'GPT-6.3 Astra · Medium', 'GPT-6.3 Astra · High'];
const on = true;
const sections = {
  Models: [
    ['model', 'Chat', 'Default model and effort. A saved choice in the direct chat takes precedence there.', models[2], models],
    ['memoryModel', 'Memory ingestion', 'Turns captured exchanges into long-term memories.', models[2], models],
    ['dreamModel', 'Dream', 'Consolidates memories while the Agent is idle.', 'Use ingestion model', ['Use ingestion model', ...models]],
    [
      'decision',
      'Classifier',
      'Groups exchanges and ranks memories and commitments.',
      'typesafe/jev-latest',
      ['typesafe/jev-latest', 'cloudflare-workers-ai/typesafe/jev', 'openai/gpt-6-luna'],
    ],
  ],
  'Working context': [
    [
      'context.limit',
      'Context budget',
      'First price tier uses the model window if there’s no price increase.',
      'First price tier',
      ['First price tier', '32k tokens', '64k tokens', '128k tokens', '256k tokens'],
    ],
    ['context.strict', 'Enforce budget', 'Drop older exchanges if compacting them isn’t enough. The transcript stays intact.', false],
    ['context.verbatimExchanges', 'Full exchanges', 'Keep the newest replies and their requests intact during normal compaction.', 1, 'exchanges', 1],
    ['context.compactedExchanges', 'Earlier exchanges', 'Keep compacted history, favoring open commitments.', 8, 'exchanges', 0],
  ],
  Memory: [
    ['brain.enabled', 'Long-term memory', 'Capture and recall across conversations. Turning this off keeps transcripts and commitments.', on],
    ['capture.idleFlushMs', 'Capture after inactivity', 'Make the latest discussion searchable after this delay. A topic change can trigger it sooner.', 10, 'min', 0],
    ['dream.enabled', 'Dream while idle', 'Run background consolidation using the Dream model.', on],
    ['dream.idle', 'Start dreaming after', 'Wait after the last memory activity before starting a cycle.', 10, 'min', 1],
  ],
  Recall: [
    ['recall.timeoutMs', 'Retrieval deadline', 'Recall runs alongside the reply. A late hint may only help on a later turn.', 4, 'sec', 1],
    ['recall.maxDepth', 'Follow memory links', 'Zero searches without following links.', 2, 'hops', 0],
    ['recall.maxHints', 'Hints per source', 'Automatic uses adaptive memory hints and up to four commitment hints.', 'Automatic', ['Automatic', '1', '2', '4', '8', '12']],
  ],
  Delegation: [
    [
      'subagents.maxDepth',
      'Delegation depth',
      'Applies to new assignments from direct chat. Guests can’t delegate.',
      'Direct children',
      ['Off', 'Direct children', 'Two levels', 'Three levels', 'Unlimited'],
    ],
    [
      'subagents.concurrent',
      'Concurrent subagents',
      'Shared across all depths for each Agent. Lowering this won’t cancel work in progress.',
      'Unlimited',
      ['1', '2', '3', '4', '6', '8', '12', '16', 'Unlimited'],
    ],
  ],
  Tools: [
    [
      'web',
      'Web tools',
      'Search needs a Brave key on the server. This controls the built-in tools, not shell access.',
      'Fetch and search',
      ['Off', 'Fetch only', 'Fetch and search'],
    ],
    ['codemode.enabled', 'Code Mode', 'Run scripts that combine tools in a sandbox.', on],
    ['codemode.models', 'Model calls in scripts', 'Allow scripts to make additional model requests.', on],
    ['codemode.timeoutMs', 'Script time limit', 'Includes time waiting for tools.', 'No limit', ['15 sec', '30 sec', '60 sec', '5 min', 'No limit']],
    [
      'codemode.maxOutputTokens',
      'Script output',
      'An explicit limit also caps the script’s own output setting.',
      'Default (10k tokens)',
      ['Default (10k tokens)', '2k tokens', '5k tokens', '10k tokens', '20k tokens'],
    ],
  ],
};
const keys = Object.values(sections)
  .flat()
  .map(([key]) => key);
let scope = 'Designer';
let mobile = innerWidth < 700;
let filtered = false;
const query = $('input[type=search]');
const active = () => drafts[scope];
const local = () => scope !== all;
const dirty = (name) => keys.some((key) => drafts[name][key] !== saved[name][key]);
const count = (name) => Object.keys(drafts[name]).length;
const base = (key, fallback) => (local() ? (saved[all][key] ?? fallback) : fallback);
const value = (key, fallback) => active()[key] ?? base(key, fallback);
const format = (v, unit) => (typeof v === 'boolean' ? (v ? 'On' : 'Off') : typeof v === 'number' ? `${v} ${unit}` : v);
const reset = '<svg viewBox="0 0 24 24"><path d="M3 10a9 9 0 1 1 1 7M3 4v6h6"/></svg>';
const people = '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.6"/><path d="M2 20a7 7 0 0 1 14 0m0-15a3.5 3.5 0 0 1 0 7m2 2q4 1 4 6"/></svg>';

function row([key, title, hint, fallback, choices, min]) {
  const v = value(key, fallback);
  const inherited = base(key, fallback);
  const changed = Object.hasOwn(active(), key);
  const id = `field-${key}`;
  let control;
  if (typeof v === 'boolean') {
    control = `<button id="${id}" role="switch" class="toggle" aria-checked="${v}" aria-label="${title}"></button>`;
  } else if (typeof v === 'number') {
    control = `<div class="number"><input id="${id}" type="number" min="${min}" required value="${v}" />${choices}</div>`;
  } else {
    control = `<select id="${id}">${choices.map((item) => `<option ${item === v ? 'selected' : ''}>${item}</option>`).join('')}</select>`;
  }
  const origin = local() ? 'All Agents' : 'Default';
  const label = changed ? `${origin}: ${format(inherited, choices)}` : local() ? 'Inherited' : '';
  const revert = `Reset ${title} to ${origin}: ${format(inherited, choices)}`;
  return `<div class="row ${changed ? 'changed' : ''} ${typeof v === 'boolean' ? 'compact' : ''}" data-key="${key}">
    <div><label for="${id}">${title}</label><small>${hint}</small></div>
    <div><div class="control">${control}${changed ? `<button class="reset" aria-label="${revert}" title="${revert}">${reset}</button>` : ''}</div>
    ${label ? `<small class="source">${label}</small>` : ''}</div>
  </div>`;
}

function render() {
  $('nav').innerHTML = scopes
    .map(
      (name, i) => `<button data-index="${i}" class="${dirty(name) ? 'dirty' : ''}" aria-pressed="${name === scope}">
    <span class="avatar" style="--color:${colors[i]}">${i ? name[0] : people}</span>${name}${i && count(name) ? `<small title="Overrides">${count(name)}</small>` : ''}</button>`,
    )
    .join('');
  $('#scope').innerHTML = scopes.map((name) => `<option value="${name}" ${name === scope ? 'selected' : ''}>${name}${dirty(name) ? ' •' : ''}</option>`).join('');
  $('h1').textContent = scope;
  $('#filter').textContent = `${local() ? 'Overrides' : 'Customized'} · ${count(scope)}`;
  $('#filter').setAttribute('aria-pressed', filtered);
  const term = query.value.toLowerCase().trim();
  const match = (text) => text.toLowerCase().includes(term);
  let html = '';
  for (const [section, fields] of Object.entries(sections)) {
    const items = fields.filter(([key, title, hint]) => {
      if (filtered && !Object.hasOwn(active(), key)) {
        return false;
      }
      if (term) {
        return match(`${section} ${key} ${title} ${hint}`);
      }
      if (filtered) {
        return true;
      }
      if (!value('brain.enabled', true) && ['capture.idleFlushMs', 'dream.enabled', 'dream.idle', 'memoryModel', 'dreamModel', 'recall.maxDepth'].includes(key)) {
        return false;
      }
      if (key === 'dream.idle' && !value('dream.enabled', true)) {
        return false;
      }
      return !key.startsWith('codemode.') || key === 'codemode.enabled' || value('codemode.enabled', true);
    });
    if (items.length) {
      html += `<section><h2>${section}</h2><div class="group">${items.map(row).join('')}</div></section>`;
    }
  }
  if (!local() && !filtered && match('Server only embedding providers credentials Brave trust MCP extensions')) {
    html += `<section><h2>Server only</h2><div class="group"><div class="row"><div>Embeddings<small>Changing the model can require re-indexing every Agent.</small></div><div>Granite · 384 dimensions</div></div><div class="row"><div>Brave Search<small>BRAVE_API_KEY</small></div><div>Connected</div></div></div></section>`;
  }
  $('#fields').innerHTML = html || `<div class="note">${term ? 'No matching settings.' : local() ? 'All settings inherited.' : 'Using defaults.'}</div>`;
  $('#save').disabled = $('#revert').disabled = !dirty(scope);
  $('footer span').textContent = dirty(scope) ? `Unsaved changes · ${scope}` : local() ? 'Inherits from All Agents' : 'Defaults for every Agent';
}

function selectScope(next) {
  scope = next;
  filtered = false;
  query.value = '';
  render();
  $('#fields').scrollTop = 0;
}
$('nav').onclick = (event) => {
  const button = event.target.closest('button');
  if (button) {
    selectScope(scopes[button.dataset.index]);
  }
};
$('#scope').onchange = (event) => selectScope(event.target.value);
$('#filter').onclick = () => {
  filtered = !filtered;
  render();
  $('#fields').scrollTop = 0;
};
query.oninput = () => {
  render();
  $('#fields').scrollTop = 0;
};
$('#fields').onclick = (event) => {
  const button = event.target.closest('button');
  if (!button) {
    return;
  }
  const key = button.closest('.row').dataset.key;
  if (button.classList.contains('reset')) {
    delete active()[key];
  } else {
    active()[key] = button.getAttribute('aria-checked') !== 'true';
  }
  render();
};
$('#fields').onchange = (event) => {
  const input = event.target;
  const key = input.closest('.row').dataset.key;
  if (!input.reportValidity()) {
    input.focus();
    return;
  }
  active()[key] = input.type === 'number' ? input.valueAsNumber : input.value;
  render();
};
$('#revert').onclick = () => {
  drafts[scope] = structuredClone(saved[scope]);
  render();
};
$('#save').onclick = () => {
  if ($('#fields input:invalid')) {
    return $('#fields input:invalid').reportValidity();
  }
  saved[scope] = structuredClone(active());
  render();
  $('footer span').textContent = 'Saved · Applies on next load';
};
function size() {
  const available = innerWidth - 16;
  const width = mobile ? Math.min(398, available) : Math.max(892, Math.min(1016, available));
  const scale = Math.min(1, available / width);
  const height = Math.max(540, Math.min(mobile ? 830 : 872, (innerHeight - 76) / scale));
  $('main').classList.toggle('mobile', mobile);
  Object.assign($('main').style, { width: `${width}px`, height: `${height}px`, transform: `scale(${scale})` });
  Object.assign($('#stage').style, { width: `${width * scale}px`, height: `${height * scale}px` });
  $('#desktop').setAttribute('aria-pressed', !mobile);
  $('#mobile').setAttribute('aria-pressed', mobile);
}
$('#desktop').onclick = () => {
  mobile = false;
  size();
};
$('#mobile').onclick = () => {
  mobile = true;
  size();
};
window.onresize = size;
size();
render();
