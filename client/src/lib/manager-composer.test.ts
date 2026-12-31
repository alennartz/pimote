import { describe, expect, it } from 'vitest';
import { managerComposerAction } from './manager-composer.js';

describe('managerComposerAction', () => {
  it('continues the manager conversation currently viewed', () => {
    expect(managerComposerAction({ conversationId: 'manager-1' }, true)).toEqual({ action: 'continue', conversationId: 'manager-1' });
  });

  it('opens a new conversation from the manager landing', () => {
    expect(managerComposerAction(undefined, false)).toEqual({ action: 'open-new' });
  });

  it('opens a new manager conversation when a code conversation is viewed', () => {
    expect(managerComposerAction({ conversationId: 'code-1' }, false)).toEqual({ action: 'open-new' });
  });

  it('opens a new conversation when no view exists despite a stale manager flag', () => {
    expect(managerComposerAction(undefined, true)).toEqual({ action: 'open-new' });
  });
});
