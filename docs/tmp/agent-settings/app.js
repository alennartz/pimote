const $ = (selector) => document.querySelector(selector);
const all = 'All Agents';
const colors = ['var(--active)', '#e7b16d', '#94bfff', '#c5a3fa', '#6acaa9'];
const teams = {
  Product: ['**/pimote'],
  Design: ['**/design-*', '**/ui-kit'],
  Engineering: ['**/pimote-*'],
};
const saved = {
  [all]: {},
  Manager: {
    name: 'Manager',
    description: 'Manages this Pimote installation.',
    soul: 'Help manage workspaces and coordinate work across conversations.',
    workspaces: '',
    teams: [],
  },
  Architect: {
    name: 'Architect',
    description: 'Reviews architecture and technical decisions.',
    soul: 'Review proposed changes against the existing architecture.',
    workspaces: '**/api-*',
    teams: ['Engineering'],
    model: 'GPT-6 Luna · Max',
    'context.verbatimExchanges': 3,
  },
  Designer: {
    name: 'Designer',
    description: 'Designs interfaces and reviews usability.',
    soul: 'Design for desktop and mobile. Show a working mockup before changing the interface.',
    workspaces: '~/repos/pimote\n**/web-*',
    teams: ['Design'],
    model: 'GPT-6 Luna · Medium',
    'dream.enabled': false,
  },
  'Product manager': {
    name: 'Product manager',
    description: 'Maintains the backlog and organizes feedback.',
    soul: 'Turn feedback into clear, actionable backlog items.',
    workspaces: '',
    teams: ['Product'],
  },
};
const scopes = Object.keys(saved);
const drafts = structuredClone(saved);
// Snapshot of the local Pi catalog for this standalone preview.
const catalog = {
  'GPT-6 Luna': {
    contextWindow: 272_000,
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0.75, cacheRead: 0.02, cacheWrite: 0.25 }] },
  },
  'GPT-6.3 Astra': {
    contextWindow: 272_000,
    cost: { input: 8, output: 40, cacheRead: 0.4, cacheWrite: 10, tiers: [{ inputTokensAbove: 272_000, input: 16, output: 60, cacheRead: 0.8, cacheWrite: 20 }] },
  },
  'Claude Haiku 5.5': {
    contextWindow: 1_000_000,
    cost: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 }] },
  },
  'Gemini 3.1 Pro Preview': {
    contextWindow: 1_048_576,
    cost: { input: 2, output: 12, cacheRead: 0.2, cacheWrite: 0, tiers: [{ inputTokensAbove: 200_000, input: 4, output: 18, cacheRead: 0.4, cacheWrite: 0 }] },
  },
  'GPT-4.1': { contextWindow: 1_047_576, cost: { input: 2, output: 8, cacheRead: 0.5, cacheWrite: 0 } },
};
const models = [
  'GPT-6 Luna · Low',
  'GPT-6 Luna · Medium',
  'GPT-6 Luna · High',
  'GPT-6 Luna · Max',
  'GPT-6.3 Astra · Medium',
  'GPT-6.3 Astra · High',
  'Claude Haiku 5.5 · High',
  'Gemini 3.1 Pro Preview · High',
  'GPT-4.1 · Off',
];
const sections = {
  Subagents: [
    ['subagents.enabled', 'Allow subagents', 'The Agent can delegate work from its direct chat.', true],
    ['subagents.maxDepth', 'Maximum depth', '1 lets the Agent start subagents. 2 lets those subagents start their own.', 2, '', 1],
    ['subagents.concurrent', 'Maximum width', 'How many subagents can work at once, across all levels combined.', 12, '', 1],
  ],
  Models: [
    ['model', 'Chat', 'A model you choose in the direct chat overrides this one for that chat only.', models[2], models],
    ['memoryModel', 'Memory model', 'Decides what to remember from conversations.', models[2], models],
    ['dreamModel', 'Dream', 'Reviews saved memories and combines related information.', 'Use memory model', ['Use memory model', ...models]],
    [
      'decision',
      'Classifier',
      'Spots changes of topic and picks relevant memories and reminders.',
      'typesafe/jev-latest',
      ['typesafe/jev-latest', 'cloudflare-workers-ai/typesafe/jev', 'openai/gpt-6-luna'],
    ],
  ],
  'Working context': [
    ['context.limit', 'Input token budget', 'First price tier or custom token limit', 'First price tier', 'tokens'],
    ['context.strict', 'Stay within budget', 'Leave older messages out of the next request if needed. You can still read them in the chat.', false],
    ['context.verbatimExchanges', 'Keep in full', 'How many recent question-and-answer pairs to keep word for word.', 1, 'pairs', 1],
    ['context.compactedExchanges', 'Keep as summaries', 'How many older pairs to include as summaries.', 8, 'pairs', 0],
  ],
  Memory: [
    ['brain.enabled', 'Long-term memory', 'Remember information across chats. Turning this off keeps chat history and commitments.', true],
    ['capture.idleFlushMs', 'Save after a pause', 'Save the discussion when the topic changes or the chat has been quiet this long.', 10, 'min', 0],
    ['dream.enabled', 'Dream while idle', 'Use quiet periods to organize saved memories.', true],
    ['dream.idle', 'Wait before dreaming', 'Time since the last memory update.', 10, 'min', 1],
  ],
  'Involuntary recall': [
    ['recall.timeoutMs', 'Search time limit', 'How long to look for relevant memories and commitments in the background.', 4, 'sec', 1],
    ['recall.maxDepth', 'Memory links to follow', 'Each step finds memories linked to the previous results. Set to 0 for direct matches only.', 2, 'steps', 0],
    ['recall.maxHints', 'Maximum reminders', 'For example, 2 allows up to two memories and two open commitments per message.', 'Automatic', 'reminders'],
  ],
  Tools: [['web', 'Web tools', 'Search uses Brave. Reading a page by URL doesn’t need a search key.', 'Read and search', ['Off', 'Read pages only', 'Read and search']]],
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
const dirty = (name) => JSON.stringify(drafts[name]) !== JSON.stringify(saved[name]);
const count = (name) => keys.filter((key) => Object.hasOwn(drafts[name], key)).length;
const escapeHtml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const displayName = (name) => saved[name].name || name;
const base = (key, fallback) => (local() ? (saved[all][key] ?? fallback) : fallback);
const value = (key, fallback) => active()[key] ?? base(key, fallback);
const format = (v, unit) => (typeof v === 'boolean' ? (v ? 'On' : 'Off') : typeof v === 'number' ? `${v} ${unit}`.trim() : v);
const reset = '<svg viewBox="0 0 24 24"><path d="M3 10a9 9 0 1 1 1 7M3 4v6h6"/></svg>';
const people = '<svg viewBox="0 0 24 24"><circle cx="9" cy="8" r="3.6"/><path d="M2 20a7 7 0 0 1 14 0m0-15a3.5 3.5 0 0 1 0 7m2 2q4 1 4 6"/></svg>';

const tokens = (n) => n.toLocaleString('en-US');
const dollars = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 3 });
function pricing() {
  const name = value('model', models[2]).split(' · ')[0];
  const { contextWindow, cost } = catalog[name];
  const next = (cost.tiers ?? [])
    .filter((tier) => ['input', 'output', 'cacheRead', 'cacheWrite'].some((rate) => tier[rate] > cost[rate]))
    .sort((a, b) => a.inputTokensAbove - b.inputTokensAbove)[0];
  const firstTier = Math.min(contextWindow, next?.inputTokensAbove ?? Infinity);
  return { name, contextWindow, cost, next, firstTier };
}
const rate = (tier) => `${dollars.format(tier.input)} input · ${dollars.format(tier.output)} output`;
function priceInfo(v) {
  const { name, contextWindow, cost, next, firstTier } = pricing();
  const cap = typeof v === 'number' ? Math.min(v, contextWindow) : firstTier;
  let note = 'No price increase within the context window.';
  if (next && firstTier < contextWindow) {
    note = `Above ${tokens(firstTier)} tokens: ${rate(next)} per million.`;
  }
  return `<small>${name} · ${tokens(contextWindow)} token window</small>
    <small>Up to ${tokens(firstTier)} tokens: ${rate(cost)} per million.</small>
    <small>${note}</small>
    ${v > contextWindow ? `<small class="limited">Using ${tokens(cap)} of ${tokens(v)} requested tokens.</small>` : ''}`;
}
function budgetControl(key, title, v, fallback) {
  const isBudget = key === 'context.limit';
  const { contextWindow, firstTier } = pricing();
  const automatic = v === fallback;
  const cap = isBudget ? contextWindow : Number.MAX_SAFE_INTEGER;
  const defaultNumber = isBudget ? firstTier : 4;
  const amount = automatic ? defaultNumber : Math.min(v, cap);
  return `<div class="budget">
    <div class="modes">
      <button data-mode="auto" aria-pressed="${automatic}">${fallback}</button>
      <button data-mode="custom" aria-pressed="${!automatic}">Custom</button>
    </div>
    ${
      automatic
        ? isBudget
          ? `<output>${tokens(firstTier)} tokens</output>`
          : ''
        : `<div class="number"><input aria-label="${title}" id="field-${key}" type="number" min="1" max="${cap}" inputmode="numeric" required value="${amount}"/>${isBudget ? 'tokens' : 'reminders'}</div>`
    }
  </div>`;
}

function row([key, title, hint, fallback, choices, min]) {
  const v = value(key, fallback);
  const inherited = base(key, fallback);
  const changed = Object.hasOwn(active(), key);
  const id = `field-${key}`;
  let control;
  if (key === 'context.limit' || key === 'recall.maxHints') {
    control = budgetControl(key, title, v, fallback);
  } else if (typeof v === 'boolean') {
    control = `<button id="${id}" role="switch" class="toggle" aria-checked="${v}" aria-label="${title}"></button>`;
  } else if (typeof v === 'number') {
    control = `<div class="number"><input id="${id}" type="number" inputmode="numeric" min="${min}" required value="${v}" />${choices}</div>`;
  } else {
    control = `<select id="${id}">${choices.map((item) => `<option ${item === v ? 'selected' : ''}>${item}</option>`).join('')}</select>`;
  }
  const origin = local() ? 'All Agents' : 'Default';
  const label = changed ? `${origin}: ${format(inherited, choices)}` : local() ? 'Inherited' : '';
  const revert = `Reset ${title} to ${origin}: ${format(inherited, choices)}`;
  return `<div class="row ${changed ? 'changed' : ''} ${typeof v === 'boolean' ? 'compact' : ''}" data-key="${key}">
    <div><label for="${id}">${title}</label>${key === 'context.limit' ? priceInfo(v) : `<small>${hint}</small>`}</div>
    <div><div class="control">${control}${changed ? `<button class="reset" aria-label="${revert}" title="${revert}">${reset}</button>` : ''}</div>
    ${label ? `<small class="source">${label}</small>` : ''}</div>
  </div>`;
}

function profile(match) {
  const agent = active();
  let html = '';
  if (match(`Profile name description instructions SOUL.md ${agent.name} ${agent.description}`)) {
    html += `<section><h2>Profile</h2><div class="group">
      <div class="identity">
        <label>Name<input data-edit="name" type="text" required pattern=".*\\S.*" ${scope === 'Manager' ? 'readonly' : ''} value="${escapeHtml(agent.name)}"></label>
        <label>Description<input data-edit="description" type="text" value="${escapeHtml(agent.description)}"></label>
      </div>
      <details class="editor"><summary>Instructions <span>SOUL.md</span></summary>
        <textarea data-edit="soul" aria-label="SOUL.md" rows="6">${escapeHtml(agent.soul)}</textarea>
      </details>
    </div></section>`;
  }
  if (match(`Workspace affinity paths globs patterns workspaces ${agent.workspaces}`)) {
    html += `<section><h2><label for="workspaces">Workspace affinity</label></h2><div class="group paths">
      <textarea id="workspaces" data-edit="workspaces" aria-label="Workspace affinity" rows="2" placeholder="~/repos/pimote&#10;**/web-*" spellcheck="false">${escapeHtml(agent.workspaces)}</textarea>
      <small>Suggest this Agent for matching workspaces. Enter one path or pattern per line.</small>
    </div></section>`;
  }
  if (match(`Teams membership workspace affinity ${Object.keys(teams).join(' ')}`)) {
    html += `<section><h2>Teams</h2><div class="group teamList">
      ${Object.entries(teams)
        .map(
          ([name, patterns]) => `<label class="team">
        <input type="checkbox" data-team="${name}" ${agent.teams.includes(name) ? 'checked' : ''} />
        <span>${name}</span><code>${patterns.join(', ')}</code>
      </label>`,
        )
        .join('')}
      <small>Joining a Team adds the Agent to its board and suggests it in the workspaces listed here.</small>
    </div></section>`;
  }
  return html;
}

const extraFields = [
  ['skills', 'Skill paths', '.agents/skills is included automatically.'],
  ['extensions', 'Extension paths', 'Use one JavaScript or TypeScript file per line.'],
  ['mcpServers', 'MCP servers', 'Use a different name for each server.'],
];
function extras(match) {
  const fields = extraFields.filter(([key, title]) => match(`Skills and extensions ${key} ${title} trusted extras`));
  if (!fields.length) {
    return '';
  }
  const rows = fields.map(([key, title, hint]) => {
    const globalValue = local() && saved[all][key];
    return `<details class="editor" ${query.value ? 'open' : ''}><summary>${title}</summary>
      ${globalValue ? `<small>All Agents</small><pre>${escapeHtml(globalValue)}</pre>` : ''}
      <textarea aria-label="${title}" rows="3" spellcheck="false" data-edit="${key}" placeholder="${key === 'mcpServers' ? '{}' : local() ? 'Add paths for this Agent' : 'Add paths for all Agents'}">${escapeHtml(active()[key] ?? '')}</textarea>
      <small>${hint}</small>
    </details>`;
  });
  return `<section><h2>Skills and extensions</h2><div class="group extras">${rows.join('')}
    <small>${local() ? 'Saving approves these additions for this Agent. Shared tools stay available.' : 'Use absolute paths or start with ~/. Only add trusted tools.'}</small>
  </div></section>`;
}

function render() {
  $('nav').innerHTML = scopes
    .map(
      (name, i) => `<button data-index="${i}" class="${dirty(name) ? 'dirty' : ''}" aria-pressed="${name === scope}">
    <span class="avatar" style="--color:${colors[i]}">${i ? escapeHtml(displayName(name)[0]) : people}</span><span class="navName">${escapeHtml(displayName(name))}</span>${i && count(name) ? `<small title="Overrides">${count(name)}</small>` : ''}</button>`,
    )
    .join('');
  $('#scope').innerHTML = scopes
    .map((name) => `<option value="${name}" ${name === scope ? 'selected' : ''}>${escapeHtml(displayName(name))}${dirty(name) ? ' •' : ''}</option>`)
    .join('');
  $('h1').textContent = displayName(scope);
  $('#filter').textContent = `${local() ? 'Overrides' : 'Customized'} · ${count(scope)}`;
  $('#filter').setAttribute('aria-pressed', filtered);
  const term = query.value.toLowerCase().trim();
  const match = (text) => text.toLowerCase().includes(term);
  let html = local() && !filtered ? profile(match) : '';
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
      return !key.startsWith('subagents.') || key === 'subagents.enabled' || value('subagents.enabled', true);
    });
    if (items.length) {
      html += `<section><h2>${section}</h2><div class="group">${items.map(row).join('')}</div></section>`;
    }
  }
  if (!filtered) {
    html += extras(match);
  }
  if (!local() && !filtered && match('Server only embedding providers credentials Brave')) {
    html += `<section><h2>Server only</h2><div class="group"><div class="row"><div>Embeddings<small>Switching models may require rebuilding the search index for every Agent.</small></div><div>Granite · 384 dimensions</div></div><div class="row"><div>Brave Search<small>BRAVE_API_KEY</small></div><div>Connected</div></div></div></section>`;
  }
  $('#fields').innerHTML = html || `<div class="note">${term ? 'No matching settings.' : local() ? 'All settings inherited.' : 'Using defaults.'}</div>`;
  updateStatus();
}
function updateStatus() {
  const pending = dirty(scope);
  $('#save').disabled = !pending;
  $('#revert').disabled = !pending;
  $('nav [aria-pressed=true]').classList.toggle('dirty', pending);
  $('footer span').textContent = pending ? 'Unsaved changes' : local() ? 'Defaults from All Agents' : 'Defaults for every Agent';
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
  if (button.dataset.mode) {
    const budget = key === 'context.limit';
    const fallback = budget ? 'First price tier' : 'Automatic';
    const current = value(key, fallback);
    const automatic = button.dataset.mode === 'auto';
    if (automatic === (current === fallback)) {
      return;
    }
    active()[key] = automatic ? fallback : budget ? pricing().firstTier : 4;
    render();
    if (!automatic) {
      const input = document.getElementById(`field-${key}`);
      input.focus();
      input.select();
    }
    return;
  }
  if (button.classList.contains('reset')) {
    delete active()[key];
  } else {
    active()[key] = button.getAttribute('aria-checked') !== 'true';
  }
  render();
};
$('#fields').oninput = ({ target }) => {
  const key = target.dataset.edit;
  if (key) {
    if (!target.value && extraFields.some(([id]) => id === key)) {
      delete active()[key];
    } else {
      active()[key] = target.value;
    }
  } else if (target.type === 'number' && Number.isInteger(target.valueAsNumber)) {
    const field = target.closest('.row').dataset.key;
    if (field === 'context.limit') {
      active()[field] = Math.max(1, Math.min(pricing().contextWindow, target.valueAsNumber));
    } else if (target.validity.valid) {
      active()[field] = target.valueAsNumber;
    }
  } else {
    return;
  }
  updateStatus();
};
$('#fields').onchange = ({ target }) => {
  const team = target.dataset.team;
  if (team) {
    active().teams = Object.keys(teams).filter((name) => (name === team ? target.checked : active().teams.includes(name)));
    updateStatus();
  } else if (target.tagName === 'SELECT' || target.type === 'number') {
    if (target.id === 'field-context.limit' && Number.isInteger(target.valueAsNumber)) {
      target.value = String(active()['context.limit']);
    }
    if (!target.reportValidity()) {
      target.focus();
      return;
    }
    active()[target.closest('.row').dataset.key] = target.type === 'number' ? target.valueAsNumber : target.value;
    render();
  }
};
$('#revert').onclick = () => {
  drafts[scope] = structuredClone(saved[scope]);
  render();
};
$('#save').onclick = () => {
  if ($('#fields input:invalid')) {
    return $('#fields input:invalid').reportValidity();
  }
  if (local()) {
    if (!active().name.trim()) {
      query.value = '';
      filtered = false;
      render();
      $('[data-edit=name]').reportValidity();
      return;
    }
    active().name = active().name.trim();
    active().workspaces = [
      ...new Set(
        active()
          .workspaces.split('\n')
          .map((s) => s.trim())
          .filter(Boolean),
      ),
    ].join('\n');
  }
  if (active().mcpServers) {
    try {
      const config = JSON.parse(active().mcpServers);
      if (!config || typeof config !== 'object' || Array.isArray(config)) {
        throw new Error();
      }
    } catch {
      $('footer span').textContent = 'Enter MCP servers as a JSON object.';
      return;
    }
  }
  saved[scope] = structuredClone(active());
  render();
  $('footer span').textContent = 'Saved';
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
if (location.hash === '#budget') {
  $('[data-key="model"]').scrollIntoView({ block: 'start' });
}
