import { describe, expect, it } from 'vitest';
import { followDecision, moveChipOrder, projectChipOrder } from './user-conversation-facts.js';

const conversation = (conversationId: string) => ({ conversationId, workspacePath: `/w/${conversationId}` });

describe('projectChipOrder', () => {
  it('keeps every conversation exactly once when the order repeats an id', () => {
    const projected = projectChipOrder([conversation('a'), conversation('b')], ['b', 'b', 'a']);

    expect(projected.map((entry) => entry.conversationId)).toEqual(['b', 'a']);
  });
});

describe('moveChipOrder', () => {
  it('moves an id to another index', () => {
    expect(moveChipOrder(['a', 'b', 'c'], 0, 2)).toEqual(['b', 'c', 'a']);
    expect(moveChipOrder(['a', 'b', 'c'], 2, 0)).toEqual(['c', 'a', 'b']);
  });

  it('refuses an out-of-range move and a move to the same slot', () => {
    expect(moveChipOrder(['a', 'b'], 1, 1)).toEqual(['a', 'b']);
    expect(moveChipOrder(['a', 'b'], -1, 1)).toEqual(['a', 'b']);
    expect(moveChipOrder(['a', 'b'], 0, 2)).toEqual(['a', 'b']);
  });
});

describe('followDecision', () => {
  const known = ['a', 'b', 'c'];

  it('navigates when another connection selected a conversation this one does not view', () => {
    expect(followDecision({ selectedConversationId: 'b', viewedConversationId: 'a', knownConversationIds: known })).toBe('navigate');
  });

  it('navigates from the dashboard to the selection', () => {
    expect(followDecision({ selectedConversationId: 'c', viewedConversationId: null, knownConversationIds: known })).toBe('navigate');
  });

  it('stays when this connection already views the selection — the loop breaker', () => {
    expect(followDecision({ selectedConversationId: 'b', viewedConversationId: 'b', knownConversationIds: known })).toBe('stay');
  });

  it('stays when nothing is selected', () => {
    expect(followDecision({ selectedConversationId: null, viewedConversationId: 'a', knownConversationIds: known })).toBe('stay');
  });

  it('stays when the selection names a conversation this connection cannot view', () => {
    expect(followDecision({ selectedConversationId: 'elsewhere', viewedConversationId: 'a', knownConversationIds: known })).toBe('stay');
  });
});
