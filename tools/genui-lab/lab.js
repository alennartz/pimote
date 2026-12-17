import { examples } from './examples.js';
import { evaluate } from './recipe.js';

const byId = (id) => document.getElementById(id);
function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) {
    node.textContent = text;
  }
  return node;
}

function description(row) {
  const box = element('span', 'description');
  box.append(element('span', '', row.label));
  if (row.detail) {
    box.append(element('small', '', row.detail));
  }
  return box;
}

function choices(view, change) {
  const group = element('fieldset', view.minimum ? 'cards' : 'choices');
  const legend = element('legend', '', view.title);
  legend.append(element('span', 'number', `${view.selected.length} / ${view.source.length}`));
  group.append(legend);
  if (!view.source.length) {
    group.append(element('small', '', 'No matching items.'));
  }
  for (const row of view.source) {
    const label = element('label', 'option');
    const input = element('input', '');
    input.type = 'checkbox';
    input.checked = view.selected.includes(row.id);
    input.disabled = input.checked && view.selected.length <= view.minimum;
    input.addEventListener('change', () => change(view.name, input.checked ? [...view.selected, row.id] : view.selected.filter((id) => id !== row.id)));
    label.append(input, description(row));
    group.append(label);
  }
  return group;
}

function list(view) {
  const box = element('div', 'pending');
  box.append(element('h3', '', view.title));
  for (const item of view.source) {
    box.append(description(item));
  }
  return box;
}

function timeline(view, change) {
  const box = element('div', 'timeline');
  box.append(element('h3', '', view.title));
  for (const event of view.source) {
    const line = element('div', 'event');
    line.append(element('span', 'time', `${event.time}s`));
    if (view.choices.includes(event.id)) {
      const active = view.selected === event.id;
      const button = element('button', 'insert');
      button.setAttribute('aria-pressed', String(active));
      button.setAttribute('aria-label', `${active ? 'Remove' : 'Insert'} ${event.label} at ${event.time}s`);
      button.append(element('span', 'plus', active ? '−' : '+'), description(active ? event : { label: event.label }));
      if (active) {
        button.append(element('small', '', 'Remove'));
      }
      button.onclick = () => change(view.name, active ? undefined : event.id);
      line.append(button);
    } else {
      line.append(description(event));
    }
    box.append(line);
  }
  return box;
}

function range(view, change) {
  const label = element('label', 'range');
  const input = element('input', '');
  Object.assign(input, { type: 'range', min: view.min, max: view.max, value: view.value });
  const output = element('output', '', `${view.value}${view.unit}`);
  input.oninput = () => {
    output.value = `${input.value}${view.unit}`;
    change(view.name, input.valueAsNumber, label);
  };
  label.append(view.title, input, output);
  return label;
}

function tokens(items) {
  const box = element('span', 'tokens');
  for (const value of items) {
    box.append(element('span', 'token', value));
  }
  if (!items.length) {
    box.textContent = 'None';
  }
  return box;
}

function compare(view) {
  const box = element('div', 'comparison');
  const title = element('div', 'row');
  title.append(element('h3', '', 'Expected'), tokens(view.expected));
  box.append(title);
  for (const { label, actual, matches } of view.alternatives) {
    const row = element('div', 'outcome');
    const diff = actual.length - view.expected.length;
    const status = matches ? 'Match' : diff === 0 ? 'Wrong sequence' : diff > 0 ? `${diff} extra` : `${-diff} missing`;
    row.append(element('span', '', label), tokens(actual), element('span', matches ? 'good' : 'bad', status));
    box.append(row);
  }
  return box;
}

const renderers = { pick: choices, list, splice: timeline, range, compare };
const values = (value) => (Array.isArray(value) ? value : [value]).map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)));
function replyPreview(reply) {
  return reply.map(({ label, value }) => {
    const part = element('div', 'part');
    part.append(element('h3', '', label));
    const items = values(value);
    if (items.length === 0) {
      part.append(element('small', '', 'None'));
    }
    if (items.length === 1 || items.every((v) => v.length < 4)) {
      part.append(element('span', '', items.join(' → ')));
    } else {
      const ul = element('ul', '');
      for (const item of items) {
        ul.append(element('li', '', item));
      }
      part.append(ul);
    }
    return part;
  });
}

function message(reply, note) {
  const lines = reply.map(({ label, value }) => `${label}: ${values(value).join('; ') || 'None'}`);
  if (note.trim()) {
    lines.push('', note.trim());
  }
  return lines.join('\n');
}

function makeSession(example) {
  return { ...example, result: evaluate(example.recipe, example.data), note: '' };
}

const sessions = examples.map(makeSession);
const state = { index: location.hash === '#splice' ? 1 : 0, mobile: innerWidth < 620 };
const current = () => sessions[state.index];

function clearCopy() {
  byId('copy').textContent = 'Copy reply';
  byId('fallback').hidden = true;
}

function render(result, keep) {
  const host = byId('views');
  const controls = 'button,input';
  const index = [...host.querySelectorAll(controls)].indexOf(document.activeElement);
  const parts = result.views.map((v, i) => (keep && host.children[i] === keep ? keep : renderers[v.op](v, change)));
  if (keep) {
    for (const [i, part] of parts.entries()) {
      if (part !== keep) {
        host.children[i].replaceWith(part);
      }
    }
  } else {
    host.replaceChildren(...parts);
    host.querySelectorAll(controls)[index]?.focus({ preventScroll: true });
  }
  byId('reply').replaceChildren(...replyPreview(result.reply));
  clearCopy();
}

function change(name, value, keep) {
  const session = current();
  try {
    session.result = evaluate(session.recipe, session.data, { ...session.result.controls, [name]: value });
    render(session.result, keep);
  } catch (error) {
    render(session.result);
    edit(true);
    byId('error').textContent = error.message;
  }
}

function edit(open) {
  const session = current();
  byId('source').hidden = open;
  byId('edit').hidden = !open;
  byId('expand').setAttribute('aria-expanded', String(open));
  byId('expand').textContent = open ? 'Close' : 'Edit recipe';
  byId('error').textContent = '';
  byId('recipe').value = session.recipe;
  byId('data').value = JSON.stringify(session.data, null, 2);
}

function show() {
  const session = current();
  for (const key of ['prompt', 'question', 'explanation', 'hint']) {
    byId(key).textContent = session[key];
  }
  document.querySelectorAll('nav button').forEach((b, i) => b.setAttribute('aria-pressed', String(state.index === i)));
  byId('source').textContent = session.recipe;
  byId('note').value = session.note;
  edit(false);
  render(session.result);
}

function fit() {
  const width = byId('stage').clientWidth;
  const desktop = Math.max(width, 580);
  const preview = document.querySelector('article');
  preview.style.width = `${state.mobile ? Math.min(390, width) : desktop}px`;
  preview.style.zoom = state.mobile ? 1 : width / desktop;
  byId('mobile').setAttribute('aria-pressed', String(state.mobile));
  byId('desktop').setAttribute('aria-pressed', String(!state.mobile));
}

for (const [i, example] of examples.entries()) {
  const button = element('button', '');
  button.append(element('span', '', `0${i + 1}`), example.title);
  button.onclick = () => {
    state.index = i;
    history.replaceState(null, '', `#${example.id}`);
    show();
  };
  document.querySelector('nav').append(button);
}
for (const device of ['mobile', 'desktop']) {
  byId(device).onclick = () => {
    state.mobile = device === 'mobile';
    fit();
  };
}
byId('reset').onclick = () => {
  sessions[state.index] = makeSession(examples[state.index]);
  show();
};
byId('expand').onclick = () => edit(byId('edit').hidden);
byId('cancel').onclick = () => edit(false);
byId('edit').onsubmit = (event) => {
  event.preventDefault();
  try {
    const recipe = byId('recipe').value;
    const data = JSON.parse(byId('data').value);
    const result = evaluate(recipe, data);
    Object.assign(current(), { data, recipe, result });
    show();
  } catch (error) {
    byId('error').textContent = error.message;
  }
};
byId('note').oninput = () => {
  current().note = byId('note').value;
  clearCopy();
};
byId('copy').onclick = async () => {
  const text = message(current().result.reply, current().note);
  try {
    await navigator.clipboard.writeText(text);
    byId('copy').textContent = 'Copied ✓';
  } catch {
    const field = byId('fallback');
    field.value = text;
    field.hidden = false;
    field.select();
  }
};
window.addEventListener('resize', fit);
show();
fit();
