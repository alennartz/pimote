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

  it('rejects unknown messages and malformed common event fields', () => {
    expect(isPimoteServerMessageEnvelope({ type: 'unknown_event' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ id: 'request-1', success: 'yes' })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'message_start', cursor: 3 })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'turn_start', sessionId: 'session-1', cursor: Number.NaN })).toBe(false);
    expect(isPimoteServerMessageEnvelope({ type: 'version_mismatch' })).toBe(false);
  });
});
