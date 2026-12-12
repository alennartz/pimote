import { describe, expect, it } from 'vitest';
import { isPimoteCommandEnvelope, isPimoteServerMessageEnvelope } from '../../shared/dist/index.js';

describe('Pimote protocol envelopes', () => {
  it('accepts known commands with valid routing fields', () => {
    expect(isPimoteCommandEnvelope({ type: 'prompt', id: 'request-1', sessionId: 'session-1' })).toBe(true);
  });

  it('rejects unknown commands and malformed routing fields', () => {
    expect(isPimoteCommandEnvelope({ type: 'unknown_command' })).toBe(false);
    expect(isPimoteCommandEnvelope({ type: 'prompt', id: 4 })).toBe(false);
    expect(isPimoteCommandEnvelope({ type: 'prompt', sessionId: null })).toBe(false);
    expect(isPimoteCommandEnvelope(null)).toBe(false);
  });

  it('accepts responses and session events with valid common fields', () => {
    expect(isPimoteServerMessageEnvelope({ id: 'request-1', success: true, data: { accepted: true } })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'message_start', sessionId: 'session-1', cursor: 3, role: 'assistant' })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'server_capabilities', capabilities: {} })).toBe(true);
  });

  it('routes board directories without a cursor and posts through session replay', () => {
    const directory = { type: 'subagent_boards', sessionId: 'root', boards: [] };
    const post = { type: 'subagent_board_post', sessionId: 'root', post: { boardId: 'team', sequence: 1, timestamp: 100 } };
    expect(isPimoteServerMessageEnvelope(directory)).toBe(true);
    expect(isPimoteServerMessageEnvelope({ ...directory, sessionId: undefined })).toBe(false);
    expect(isPimoteServerMessageEnvelope(post)).toBe(false);
    expect(isPimoteServerMessageEnvelope({ ...post, cursor: 5 })).toBe(true);
  });

  it('accepts change-history commands and the unbuffered notification', () => {
    for (const type of ['list_change_histories', 'get_change_history_preview', 'get_change_history', 'compare_change_history', 'get_change_patch', 'get_change_transcript']) {
      expect(isPimoteCommandEnvelope({ type, id: 'request-1', sessionId: 'root' })).toBe(true);
    }
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', sessionId: 'root', historyId: 'history' })).toBe(true);
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', historyId: 'history' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'change_history_changed', sessionId: 'root', historyId: 2 })).toBe(false);
  });

  it('recognizes a direct invitation without a replay cursor and rejects a missing inviter', () => {
    const invitation = { type: 'session_invitation', sessionId: 'chat', sessionName: '', folderPath: '/p' };
    expect(isPimoteServerMessageEnvelope({ ...invitation, fromUser: 'alice' })).toBe(true);
    expect(isPimoteServerMessageEnvelope(invitation)).toBe(false);
  });

  it('rejects unknown messages and malformed common event fields', () => {
    expect(isPimoteServerMessageEnvelope({ type: 'unknown_event' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ id: 'request-1', success: 'yes' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'message_start', cursor: 3 })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'turn_start', sessionId: 'session-1', cursor: Number.NaN })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'version_mismatch' })).toBe(false);
  });
});
