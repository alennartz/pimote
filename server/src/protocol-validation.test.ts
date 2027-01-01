import { describe, expect, it } from 'vitest';
import { isPimoteCommandEnvelope, isPimoteServerMessageEnvelope } from '../../shared/dist/index.js';

describe('Pimote protocol envelopes', () => {
  it('accepts known commands with valid routing fields', () => {
    expect(isPimoteCommandEnvelope({ type: 'prompt', id: 'request-1', conversationId: 'conversation-1' })).toBe(true);
  });

  it('rejects unknown commands and malformed routing fields', () => {
    expect(isPimoteCommandEnvelope({ type: 'unknown_command' })).toBe(false);
    expect(isPimoteCommandEnvelope({ type: 'prompt', id: 4 })).toBe(false);
    expect(isPimoteCommandEnvelope({ type: 'prompt', conversationId: null })).toBe(false);
    expect(isPimoteCommandEnvelope(null)).toBe(false);
  });

  it('recognizes server-level task workspace requests across the lifecycle', () => {
    const primary = '/source';
    const id = 'task';
    for (const request of [
      { op: 'index', tab: 'all', primary, query: 'issue', offset: 10, limit: 20, includeArchived: true },
      { op: 'list', primary },
      { op: 'list', primary, id },
      { op: 'choices', primary, basedOn: id, rootBranch: 'release/test' },
      {
        op: 'create',
        primary,
        name: 'Change',
        goal: 'Add filters.\nKeep search fast.',
        overrides: [
          { name: 'api', mode: 'worktree', branch: 'main' },
          { name: 'web', mode: 'shared' },
        ],
      },
      { op: 'set_goal', id, goal: 'Ship the filters.' },
      { op: 'set_goal', id, goal: null, expectedUpdatedAt: 123 },
      { op: 'isolate', id, name: 'web', branch: 'release/test' },
      { op: 'archives', scope: 'mine', query: 'issue', offset: 1, limit: 2 },
      { op: 'archives', scope: 'all' },
      { op: 'archive', primary, ids: [id], landed: { api: 'a'.repeat(40) } },
      { op: 'archive', primary, ids: [id] },
      { op: 'restore', id, replacements: { api: 'release/test' } },
      { op: 'transcript', id, conversationId: 'conversation' },
    ]) {
      expect(isPimoteCommandEnvelope({ type: 'task_workspace', id: 'request', request }), request.op).toBe(true);
    }
  });

  it('allows task creation without a goal and rejects malformed or misplaced goals', () => {
    const request = { op: 'create', primary: '/source', name: 'Change', overrides: [] };
    expect(isPimoteCommandEnvelope({ type: 'task_workspace', request })).toBe(true);
    for (const goal of [42, '  ', 'a\0b', 'a'.repeat(8001)]) {
      expect(isPimoteCommandEnvelope({ type: 'task_workspace', request: { ...request, goal } })).toBe(false);
    }
    expect(isPimoteCommandEnvelope({ type: 'task_workspace', request: { op: 'reopen', id: 'task', goal: 'New goal' } })).toBe(false);
  });

  it('rejects malformed task filters before dispatch', () => {
    for (const invalid of [{ tab: 'deleted' }, { offset: -1 }, { limit: 1.5 }, { query: 1 }, { includeArchived: 'false' }, { primary: '' }]) {
      expect(isPimoteCommandEnvelope({ type: 'task_workspace', request: { op: 'index', tab: 'active', ...invalid } })).toBe(false);
    }
    for (const request of [
      { op: 'ready', id: 'one' },
      { op: 'reopen', id: 'one' },
      { op: 'index', tab: 'ready' },
      { op: 'archives' },
      { op: 'archives', scope: 'all', viewer: 'other' },
    ]) {
      expect(isPimoteCommandEnvelope({ type: 'task_workspace', request })).toBe(false);
    }
    expect(isPimoteCommandEnvelope({ type: 'search_launcher', query: '', taskCapableOnly: 'yes' })).toBe(false);
  });

  it('accepts responses and conversation events with valid common fields', () => {
    expect(isPimoteServerMessageEnvelope({ id: 'request-1', success: true, data: { accepted: true } })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'message_start', conversationId: 'conversation-1', cursor: 3, role: 'assistant' })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'server_capabilities', capabilities: {} })).toBe(true);
  });

  it('routes board directories without a cursor and posts through conversation replay', () => {
    const directory = { type: 'subagent_boards', conversationId: 'root', boards: [] };
    const post = { type: 'subagent_board_post', conversationId: 'root', post: { boardId: 'team', sequence: 1, timestamp: 100 } };
    expect(isPimoteServerMessageEnvelope(directory)).toBe(true);
    expect(isPimoteServerMessageEnvelope({ ...directory, conversationId: undefined })).toBe(false);
    expect(isPimoteServerMessageEnvelope(post)).toBe(false);
    expect(isPimoteServerMessageEnvelope({ ...post, cursor: 5 })).toBe(true);
  });

  it('accepts change-history commands and the unbuffered notification', () => {
    for (const type of [
      'list_change_histories',
      'get_change_history_preview',
      'get_change_history',
      'compare_change_history',
      'get_change_patch',
      'check_change_quotes',
      'get_change_transcript',
    ]) {
      expect(isPimoteCommandEnvelope({ type, id: 'request-1', conversationId: 'root' })).toBe(true);
    }
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', conversationId: 'root', historyId: 'history' })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', historyId: 'history' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', conversationId: 'root', historyId: 2 })).toBe(false);
  });

  it('recognizes a direct invitation without a replay cursor and rejects a missing inviter', () => {
    const invitation = { type: 'conversation_invitation', conversationId: 'chat', conversationName: '', workspacePath: '/p' };
    expect(isPimoteServerMessageEnvelope({ ...invitation, fromUser: 'alice' })).toBe(true);
    expect(isPimoteServerMessageEnvelope(invitation)).toBe(false);
  });

  it('rejects unknown messages and malformed common event fields', () => {
    expect(isPimoteServerMessageEnvelope({ type: 'unknown_event' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ id: 'request-1', success: 'yes' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'message_start', cursor: 3 })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'turn_start', conversationId: 'conversation-1', cursor: Number.NaN })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'version_mismatch' })).toBe(false);
  });
});
