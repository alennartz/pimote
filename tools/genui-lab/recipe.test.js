import assert from 'node:assert/strict';
import test from 'node:test';
import { examples } from './examples.js';
import { evaluate } from './recipe.js';

function interaction(id) {
  const { recipe, data } = examples.find((example) => example.id === id);
  const session = { inputs: {} };
  return (changes = {}) => {
    const { controls, reply } = evaluate(recipe, data, { ...session.inputs, ...changes });
    session.inputs = controls;
    return Object.fromEntries(reply.map(({ label, value }) => [label, value]));
  };
}

await test('narrowing or reopening a decision cannot implicitly authorize new work', () => {
  const answer = interaction('overlap');
  const initial = answer();
  const narrowed = answer({ meanings: ['retire'] });
  assert.deepEqual(narrowed['Start now'], initial['Start now']);
  assert.ok(narrowed.Hold.includes('Delete the Midnight palette'));
  const explicit = answer({ start: ['migrate'] });
  assert.deepEqual(explicit['Start now'], ['Switch saved Midnight profiles to System']);
  const reopened = answer({ meanings: ['hide', 'retire'] });
  assert.deepEqual(reopened['Start now'], []);
  assert.deepEqual(answer({ meanings: ['retire'] })['Start now'], []);
});

await test('an intentional second send can be lost even when the delivery count looks correct', () => {
  const answer = interaction('splice');
  const original = answer();
  assert.deepEqual(original['Expected deliveries'], ['A']);
  const before = answer({ trace: 'b3', window: 4 });
  assert.deepEqual(before['Expected deliveries'], ['A', 'B']);
  assert.deepEqual(before['By text'], ['A', 'A']);
  assert.deepEqual(before['By send ID'], ['A', 'B']);
  const after = answer({ trace: 'b9', window: 5 });
  assert.deepEqual(after['By text'], ['A', 'B']);
  assert.deepEqual(after['Every attempt'], ['A', 'A', 'B']);
  assert.deepEqual(answer({ trace: undefined }), original);
});
