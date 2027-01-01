import { AGENT_CONVERSATION_FEATURES, LEGACY_CONVERSATION_FEATURES } from '@pimote/shared';
import type { ConversationFeature, ConversationHarnessDescriptor, ConversationState } from '@pimote/shared';

export type ConversationHarness = ConversationHarnessDescriptor;

type HarnessIdentity = Pick<ConversationState, 'harnessId' | 'harnessLabel'>;

export function getHarnessLabel(conversation: HarnessIdentity): string {
  return conversation.harnessLabel ?? conversation.harnessId ?? 'Pi';
}

type FeatureSource = Pick<ConversationState, 'features'> & { durable?: true; team?: true };

// Agents and Team boards have their own runtimes. Missing harness capabilities
// on these surfaces must not opt them into the legacy Pi command set.
export function hasConversationFeature(conversation: FeatureSource | null | undefined, feature: ConversationFeature): boolean {
  if (!conversation || conversation.team) {
    return false;
  }
  if (conversation.durable) {
    return AGENT_CONVERSATION_FEATURES.includes(feature);
  }
  return (conversation.features ?? LEGACY_CONVERSATION_FEATURES).includes(feature);
}
