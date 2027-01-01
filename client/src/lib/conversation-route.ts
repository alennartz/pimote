/**
 * Decision logic for "the URL wants conversation X on screen".
 *
 * A conversation URL can arrive before the registry knows the conversation: a deep link,
 * a reload that lost the in-memory view, or a notification adoption whose load
 * has not completed. The decision is deliberately load-then-show: never bounce
 * home while the conversation can still be loaded — the workspace need not be known,
 * the server resolves it by id; fall back only after the load was attempted
 * (the server no longer knows the conversation) or for a client-local placeholder
 * id.
 *
 * Direction matters: the URL only leads on a real navigation (deep link,
 * reload, back/forward). When the registry switches views it navigates the URL
 * one tick later, so on registry-driven re-runs the URL is stale — acting on
 * it would undo the user's click mid-flight (or fall back off a just-rekeyed
 * optimistic id). Those runs wait for the URL to catch up.
 *
 * Pure so the route page stays a thin adapter over goto()/openExistingConversation
 * and this contract is unit-testable.
 */

export type ConversationRouteDecision =
  /** The URL is behind a registry-led view change — let it catch up first. */
  | { action: 'wait' }
  /** The registry holds the conversation — adopt it into the view as-is. */
  | { action: 'adopt' }
  /** Load not yet attempted — trigger open_conversation (the server resolves the workspace when the URL doesn't know it), then adopt when it appears. */
  | { action: 'load'; workspacePath: string | undefined }
  /** Load failed or unresolvable — show the first active conversation, or the dashboard when null. */
  | { action: 'fallback'; conversationId: string | null };

export function decideConversationRoute(input: {
  /** The conversation id the URL asks for. */
  conversationId: string;
  /** The conversation is already in the registry (adoptRouteView would succeed). */
  inRegistry: boolean;
  /** Workspace path from the URL, subscribed conversations, or a prior notification — undefined when unresolvable. */
  workspacePath: string | undefined;
  /** A load for this id was already triggered from this route; the registry still doesn't have it. */
  loadAttempted: boolean;
  /** Conversation ids currently in the registry, used to pick the fallback. */
  activeConversationIds: Iterable<string>;
  /** The URL param changed since the previous decision (deep link, reload, back/forward). */
  urlChanged: boolean;
  /** The registry is navigating the browser toward its chosen view; the URL has not caught up yet. */
  viewNavigationPending: boolean;
}): ConversationRouteDecision {
  if (input.viewNavigationPending && !input.urlChanged) {
    return { action: 'wait' };
  }
  if (input.inRegistry) {
    return { action: 'adopt' };
  }
  // Optimistic placeholders (pending-*) are client-local fictions the server
  // can never resolve — fall back instead of asking. They are not fallback
  // targets either (below).
  if (input.conversationId.startsWith('pending-')) {
    return { action: 'fallback', conversationId: null };
  }
  if (!input.loadAttempted) {
    return { action: 'load', workspacePath: input.workspacePath };
  }

  // Optimistic placeholders (pending-*) are not real conversations to fall back onto.
  const fallback = [...input.activeConversationIds].find((id) => !id.startsWith('pending-')) ?? null;
  return { action: 'fallback', conversationId: fallback };
}
