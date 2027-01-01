import { describe, expect, it } from 'vitest';
import { decideConversationRoute } from './conversation-route.js';

// The regression this pins: a conversation URL must not bounce straight back to the
// dashboard while the conversation can still be loaded. Navigation waits for the
// conversation to appear in the registry; only a failed load (or an id nothing can
// resolve) falls back to the first active conversation or home.
//
// Direction matters too: the registry leads when it switches views (it then
// navigates the URL one tick later), the URL leads on a real navigation (deep
// link, reload, back/forward). While the URL is still catching up to a
// registry-led switch it is stale — acting on it undoes the user's click
// mid-flight (the "New conversation" flicker-then-bounce regression).

describe('decideConversationRoute', () => {
  it('adopts immediately when the registry already knows the conversation', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: true,
      workspacePath: '/repos/proj',
      loadAttempted: false,
      activeConversationIds: ['s-other'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'adopt' });
  });

  it('triggers a load instead of bouncing home when the workspace is known', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: false,
      workspacePath: '/repos/proj',
      loadAttempted: false,
      activeConversationIds: ['s-other'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'load', workspacePath: '/repos/proj' });
  });

  it('triggers a load even when the workspace is unknown — the server resolves it by id', () => {
    const decision = decideConversationRoute({
      conversationId: 's-deep',
      inRegistry: false,
      workspacePath: undefined,
      loadAttempted: false,
      activeConversationIds: ['s-other'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'load', workspacePath: undefined });
  });

  it('never asks the server about an optimistic placeholder id — it falls straight back', () => {
    // pending-* ids are client-local fictions (the New chip); the server can
    // never resolve them, so no load is attempted.
    const decision = decideConversationRoute({
      conversationId: 'pending-uuid',
      inRegistry: false,
      workspacePath: undefined,
      loadAttempted: false,
      activeConversationIds: ['s-first', 's-new'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: null });
  });

  it('falls back home without loading a missing placeholder when its workspace is known', () => {
    const decision = decideConversationRoute({
      conversationId: 'pending-uuid',
      inRegistry: false,
      workspacePath: '/repos/proj',
      loadAttempted: false,
      activeConversationIds: ['s-first'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: null });
  });

  it('adopts a live placeholder before applying the missing-placeholder fallback', () => {
    const decision = decideConversationRoute({
      conversationId: 'pending-uuid',
      inRegistry: true,
      workspacePath: '/repos/proj',
      loadAttempted: false,
      activeConversationIds: ['pending-uuid'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'adopt' });
  });

  it('lets back and forward navigation outrank a pending registry marker', () => {
    const decision = decideConversationRoute({
      conversationId: 'pending-uuid',
      inRegistry: false,
      workspacePath: '/repos/proj',
      loadAttempted: false,
      activeConversationIds: ['s-first'],
      urlChanged: true,
      viewNavigationPending: true,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: null });
  });

  it('falls back to the first active conversation after a failed load — no retry loop, no eager home', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: false,
      workspacePath: '/repos/proj',
      loadAttempted: true,
      activeConversationIds: ['s-other'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: 's-other' });
  });

  it('falls back home when nothing can resolve the conversation id', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: false,
      workspacePath: undefined,
      loadAttempted: true,
      activeConversationIds: ['s-other'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: 's-other' });
  });

  it('falls home when there is no conversation to fall back to', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: false,
      workspacePath: '/repos/proj',
      loadAttempted: true,
      activeConversationIds: [],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: null });
  });

  it('skips optimistic placeholder conversations when picking the fallback', () => {
    const decision = decideConversationRoute({
      conversationId: 's-first',
      inRegistry: false,
      workspacePath: undefined,
      loadAttempted: true,
      activeConversationIds: ['pending-uuid', 's-real'],
      urlChanged: true,
      viewNavigationPending: false,
    });

    expect(decision).toEqual({ action: 'fallback', conversationId: 's-real' });
  });

  describe('registry-led navigation in flight (URL behind the view)', () => {
    it('waits instead of re-adopting the stale URL conversation', () => {
      // Conversation switch: viewed is already the target, the URL still shows the
      // previous conversation. Adopting the URL here flickers the old view back.
      const decision = decideConversationRoute({
        conversationId: 's-first',
        inRegistry: true,
        workspacePath: '/repos/proj',
        loadAttempted: false,
        activeConversationIds: ['s-first', 's-target'],
        urlChanged: false,
        viewNavigationPending: true,
      });

      expect(decision).toEqual({ action: 'wait' });
    });

    it('waits instead of falling back off a dead placeholder URL (the New chip rekey)', () => {
      // The optimistic pending-* id was already rekeyed to its real id and the
      // registry is navigating there; the URL still says /conversations/pending-….
      // Falling back here bounces the user to the first conversation.
      const decision = decideConversationRoute({
        conversationId: 'pending-uuid',
        inRegistry: false,
        workspacePath: undefined,
        loadAttempted: false,
        activeConversationIds: ['s-first', 's-new'],
        urlChanged: false,
        viewNavigationPending: true,
      });

      expect(decision).toEqual({ action: 'wait' });
    });

    it('a real navigation outranks a stale in-flight marker', () => {
      const decision = decideConversationRoute({
        conversationId: 's-first',
        inRegistry: false,
        workspacePath: undefined,
        loadAttempted: true,
        activeConversationIds: ['s-first'],
        urlChanged: true,
        viewNavigationPending: true,
      });

      expect(decision).toEqual({ action: 'fallback', conversationId: 's-first' });
    });

    it('adopts the URL once the registry stops leading', () => {
      // "URL one step behind" without any registry navigation in flight: the
      // pending→real rekey landed before this effect ran. Adopt as usual.
      const decision = decideConversationRoute({
        conversationId: 's-new',
        inRegistry: true,
        workspacePath: '/repos/proj',
        loadAttempted: false,
        activeConversationIds: ['s-new'],
        urlChanged: false,
        viewNavigationPending: false,
      });

      expect(decision).toEqual({ action: 'adopt' });
    });
  });
});
