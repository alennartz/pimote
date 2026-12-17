function requireValue(ok, message) {
  if (!ok) {
    throw new Error(message);
  }
}

function rows(value, name) {
  requireValue(Array.isArray(value), `Expected a table: ${name}`);
  requireValue(value.length <= 100 && value.every((r) => typeof r?.id === 'string' && r.id), `${name} needs at most 100 rows with string IDs`);
  requireValue(new Set(value.map((r) => r.id)).size === value.length, `${name} has duplicate IDs`);
  return value;
}

function column(table, field) {
  return table.map((row) => {
    requireValue(Object.hasOwn(row, field), `Missing ${field} on ${row.id}`);
    return row[field];
  });
}

function timed(table) {
  requireValue(
    table.every((r) => Number.isFinite(r.time)),
    'Each event needs a numeric time',
  );
  return table.toSorted((a, b) => a.time - b.time);
}

function unique(table, key, window) {
  const seen = new Map();
  column(table, key);
  return (window === undefined ? table : timed(table)).filter((row) => {
    const previous = seen.get(row[key]);
    if (previous && (window === undefined || row.time - previous.time < window)) {
      return false;
    }
    seen.set(row[key], row);
    return true;
  });
}

// Carry forward only still-eligible choices. Expanding a set must never silently grant new permissions.
function pick(source, initial, minimum, previous) {
  const ids = previous ?? (initial === 'all' ? source.map((r) => r.id) : []);
  const selected = source.filter((r) => ids.includes(r.id));
  requireValue(selected.length >= minimum, `Select at least ${minimum}`);
  return selected;
}

export function evaluate(recipe, data, inputs = {}) {
  const bindings = new Map(Object.entries(data));
  const controls = Object.create(null);
  const views = [];
  const reply = [];
  const table = (key) => rows(bindings.get(key), key);
  const lines = recipe.split('\n');
  requireValue(lines.length <= 50 && recipe.length <= 5000, 'Recipe is too long');

  function step(name, op, args) {
    const [a, b, c, d, e] = args;
    switch (op) {
      case 'pick': {
        const source = table(a);
        requireValue(['all', 'none'].includes(b) && ['0', '1'].includes(c), 'Use pick table all|none 0|1 "Title"');
        const selected = pick(source, b, Number(c), inputs[name]);
        controls[name] = selected.map((r) => r.id);
        views.push({ op, name, title: d, source, selected: controls[name], minimum: Number(c) });
        return selected;
      }
      case 'every':
      case 'any': {
        const ids = column(table(c), 'id');
        return table(a).filter((row) => {
          requireValue(Array.isArray(row[b]), `Expected a list in ${a}.${b}`);
          const matches = (id) => row[b].includes(id);
          return ids.length > 0 && (op === 'every' ? ids.every(matches) : ids.some(matches));
        });
      }
      case 'except': {
        const excluded = new Set(column(table(b), 'id'));
        return table(a).filter((r) => !excluded.has(r.id));
      }
      case 'list': {
        const source = table(a);
        if (source.length) {
          views.push({ op, source, title: b });
        }
        return;
      }
      case 'splice': {
        const base = table(a);
        const options = table(b);
        const selected = options.find((r) => r.id === inputs[name]);
        controls[name] = selected?.id;
        views.push({ op, name, title: c, source: timed(rows([...base, ...options], name)), choices: column(options, 'id'), selected: selected?.id });
        return timed(selected ? [...base, selected] : base);
      }
      case 'range': {
        const [min, max, initial] = [a, b, c].map(Number);
        requireValue([min, max, initial].every(Number.isSafeInteger) && min <= initial && initial <= max, 'Use range min max initial "Title" "unit"');
        const value = inputs[name] ?? initial;
        controls[name] = value;
        views.push({ op, name, title: d, min, max, value, unit: e ?? '' });
        return value;
      }
      case 'where':
        return table(a).filter((r) => Object.hasOwn(r, b) && r[b]);
      case 'unique': {
        const window = bindings.get(c);
        requireValue(!c || Number.isFinite(window), `Unknown time window: ${c}`);
        return unique(table(a), b, window);
      }
      case 'compare': {
        requireValue(args.length >= 4 && args.length % 2 === 0, 'Use compare field target "Label" table …');
        const expected = column(table(b), a);
        const alternatives = [];
        for (let i = 2; i < args.length; i += 2) {
          const actual = column(table(args[i + 1]), a);
          const matches = actual.length === expected.length && actual.every((v, k) => v === expected[k]);
          alternatives.push({ label: args[i], actual, matches });
        }
        views.push({ op, expected, alternatives });
        return;
      }
      case 'reply': {
        const [key, field] = b.split('.');
        requireValue(bindings.has(key), `Unknown binding: ${key}`);
        reply.push({ label: a, value: field ? column(table(key), field) : bindings.get(key) });
        return;
      }
      default:
        throw new Error(`Unknown operation: ${op}`);
    }
  }

  for (const [index, line] of lines.entries()) {
    if (!line.trim()) {
      continue;
    }
    try {
      requireValue((line.match(/"/g) ?? []).length % 2 === 0, 'Unclosed quote');
      const words = line.match(/"[^"]*"|[^\s"]+/g).map((word) => word.replaceAll(/^"|"$/g, ''));
      const name = words[1] === '=' ? words.splice(0, 2)[0] : undefined;
      const op = words.shift();
      const outputOnly = ['list', 'reply', 'compare'].includes(op);
      requireValue(outputOnly ? !name : name && /^\w+$/.test(name) && !bindings.has(name), outputOnly ? 'No assignment expected' : 'Assign to a new name');
      const result = step(name, op, words);
      if (name) {
        bindings.set(name, result);
      }
    } catch (error) {
      throw new Error(`Line ${index + 1}: ${error.message}`, { cause: error });
    }
  }
  requireValue(reply.length > 0, 'Add at least one reply line');
  return { controls, views, reply };
}
