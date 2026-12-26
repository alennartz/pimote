import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettings } from '../dist/settings.js';

const models = [
  { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5-5' },
  { value: 'opus', displayName: 'Opus', resolvedModel: 'claude-opus-5-5', supportsEffort: true, supportedEffortLevels: ['low', 'high', 'max'] },
  { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5-5' },
];

async function session(query, commands = []) {
  const events = [];
  const settings = await createSettings(query, { models, commands }, (event) => events.push(event), 'isolated');
  return { settings, events };
}

void test('model aliases survive refresh only when confirmed by the CLI', async () => {
  const summary = { model: 'claude-opus-5-5' };
  const { settings, events } = await session({
    getContextUsage: async () => summary,
    async setModel(id) {
      if (id === 'sonnet') {
        summary.model = 'claude-sonnet-5-5';
      }
      // Other aliases leave the wire model unchanged.
    },
  });
  assert.deepEqual(settings.models.snapshot().current, { id: 'opus', name: 'Opus', availableThinkingLevels: ['low', 'high', 'max'] });
  assert.equal(settings.thinking, undefined);
  await assert.rejects(settings.models.select('missing'), /does not offer/);
  await settings.models.select('default');
  await settings.refresh();
  assert.equal(settings.models.snapshot().current.id, 'default');
  await settings.models.select('sonnet');
  assert.equal(settings.models.snapshot().current.id, 'sonnet');
  await assert.rejects(settings.models.select('opus'), /did not confirm/);
  assert.equal(settings.models.snapshot().current.id, 'sonnet');
  assert.deepEqual(events, []);
});

void test('turn updates reveal only a known model and emit valid, changed context occupancy from summaries', async () => {
  const summary = { model: 'unlisted', totalTokens: 102, rawMaxTokens: 100 };
  const requests = [];
  const { settings, events } = await session({
    async getContextUsage(options) {
      requests.push(options);
      return summary;
    },
  });
  assert.equal(settings.models, undefined);
  settings.receive({ type: 'system', subtype: 'init', model: 'claude-sonnet-5-5' });
  assert.equal(settings.models.snapshot().current.id, 'sonnet');
  summary.model = 'sonnet';
  await settings.refresh();
  await settings.refresh();
  summary.totalTokens = -1;
  await settings.refresh();
  summary.model = 'unlisted';
  await settings.refresh();
  assert.equal(settings.models, undefined);
  assert.ok(requests.every((options) => options.detail === 'summary'));
  assert.deepEqual(events, [{ type: 'settings_changed' }, { type: 'context_usage', used: 102, size: 100 }, { type: 'settings_changed' }]);
});

void test('a failed control or missing read-back never substitutes the requested model', async () => {
  const { settings } = await session({
    async getContextUsage() {
      throw new Error('No summary available');
    },
    async setModel(id) {
      if (id === 'default') {
        throw new Error('Private CLI output');
      }
    },
  });
  assert.equal(settings.models, undefined);
  settings.receive({ type: 'system', subtype: 'init', model: 'opus' });
  await assert.rejects(settings.models.select('default'), /Claude could not change models/);
  assert.equal(settings.models.snapshot().current.id, 'opus');
  await assert.rejects(settings.models.select('sonnet'), /did not confirm/);
  assert.equal(settings.models, undefined);
});

void test('effort choices require an applied value, track caps and disappear on unsupported models', async () => {
  const applied = { model: 'claude-opus-5-5', effort: 'high' };
  const { settings } = await session({
    getContextUsage: async () => ({ model: applied.model }),
    getSettings: async () => ({ applied }),
    async setModel(id) {
      applied.model = id;
    },
    async applyFlagSettings({ effortLevel }) {
      applied.effort = effortLevel === 'max' ? 'high' : effortLevel;
    },
  });
  assert.equal(settings.thinking.snapshot().current.id, 'high');
  await assert.rejects(settings.thinking.select('medium'), /does not offer/);
  await settings.thinking.select('low');
  assert.equal(settings.thinking.snapshot().current.id, 'low');
  await assert.rejects(settings.thinking.select('max'), /did not confirm/);
  assert.equal(settings.thinking.snapshot().current.id, 'high');
  await settings.models.select('sonnet');
  assert.equal(settings.thinking, undefined);
  await settings.models.select('opus');
  applied.effort = null;
  await settings.refresh();
  assert.equal(settings.thinking, undefined);
});

void test('command pushes replace suggestions, retaining only supported, non-terminal builtins', async () => {
  const command = (name) => ({ name, builtin: true, description: `Run ${name}`, argumentHint: '' });
  const review = { ...command('review'), argumentHint: '[target]' };
  const unsafe = ['compact', 'clear', 'reset', 'new', 'login', 'config', 'loop', 'goal', 'exit', 'model'].map(command);
  const { settings, events } = await session({ getContextUsage: async () => ({ model: 'opus' }) }, [review, ...unsafe, { ...command('usage'), builtin: false }]);
  assert.deepEqual(settings.promptCommands, [{ name: 'review', description: 'Run review', argumentHint: '[target]' }]);
  settings.receive({ type: 'system', subtype: 'init', model: 'opus', slash_commands: ['review'], terminal_slash_commands: ['review'] });
  assert.deepEqual(settings.promptCommands, []);
  const change = { type: 'system', subtype: 'commands_changed', commands: [review, command('context'), ...unsafe] };
  settings.receive(change);
  settings.receive(change);
  assert.deepEqual(settings.promptCommands, [{ name: 'context', description: 'Run context' }]);
  settings.receive({ ...change, commands: [] });
  assert.deepEqual(settings.promptCommands, []);
  assert.deepEqual(
    events,
    Array.from({ length: 3 }, () => ({ type: 'commands_changed' })),
  );
});
