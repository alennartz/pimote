/**
 * The user's shared conversation facts: chip order and the selected conversation. One
 * `user_conversations_changed` carries both (D4), because they are one user-level
 * truth that every connection of the user reconciles in the same pass.
 *
 * Pure so the registry stays a thin adapter over these decisions.
 */

/** One event's worth of user-level conversation facts. */
export interface UserConversationFacts {
  /** Every open conversation id in chip order. */
  order: ReadonlyArray<string>;
  /** The user's selected conversation, or null when none is selected. */
  selectedConversationId: string | null;
  /** An automatic queue selection is not a navigation request to other tabs. */
  automatic?: boolean;
  /** Epoch of `order`, echoed as `baseVersion` on the next whole-order write. */
  orderVersion: number;
}

/**
 * Project conversations into the chip order. Ids the registry does not hold drop
 * out, and conversations the order omits append in registry order — a newly opened
 * conversation therefore lands at the end without a re-sort (D6).
 */
export function projectChipOrder<T extends { conversationId: string }>(conversations: ReadonlyArray<T>, order: ReadonlyArray<string>): Array<T> {
  const byId = new Map(conversations.map((conversation) => [conversation.conversationId, conversation]));
  const projected: Array<T> = [];
  const seen = new Set<string>();
  for (const id of order) {
    const conversation = byId.get(id);
    if (!conversation || seen.has(id)) {
      continue;
    }
    seen.add(id);
    projected.push(conversation);
  }
  for (const conversation of conversations) {
    if (seen.has(conversation.conversationId)) {
      continue;
    }
    seen.add(conversation.conversationId);
    projected.push(conversation);
  }
  return projected;
}

/** Move one id to another index. A move that cannot happen returns the order
 *  unchanged, so a caller can compare before pushing a whole-order write. */
export function moveChipOrder(order: ReadonlyArray<string>, fromIndex: number, toIndex: number): Array<string> {
  const next = [...order];
  if (fromIndex === toIndex || fromIndex < 0 || toIndex < 0 || fromIndex >= next.length || toIndex >= next.length) {
    return next;
  }
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved);
  return next;
}

export type FollowDecision =
  /** The selection is a conversation this connection can view and does not. */
  | 'navigate'
  /** No selection, an unknown id, or the view already matches it. */
  | 'stay';

/**
 * Whether a user-level selection moves this connection's view (D1). Staying
 * put when the view already matches is what breaks the loop: a follow must
 * never answer with its own `view_conversation`.
 */
export function followDecision(input: { selectedConversationId: string | null; viewedConversationId: string | null; knownConversationIds: Iterable<string> }): FollowDecision {
  if (!input.selectedConversationId) {
    return 'stay';
  }
  if (input.selectedConversationId === input.viewedConversationId) {
    return 'stay';
  }
  for (const id of input.knownConversationIds) {
    if (id === input.selectedConversationId) {
      return 'navigate';
    }
  }
  return 'stay';
}
