import { AGENT_CONVERSATION_FEATURES, LEGACY_SESSION_FEATURES } from '@pimote/shared';
import type { ConversationFeature, SessionHarnessDescriptor, ConversationState } from '@pimote/shared';

export type SessionHarness = SessionHarnessDescriptor;

type HarnessIdentity = Pick<ConversationState, 'harnessId' | 'harnessLabel'>;

export function getHarnessLabel(session: HarnessIdentity): string {
  return session.harnessLabel ?? session.harnessId ?? 'Pi';
}

type FeatureSource = Pick<ConversationState, 'features'> & { durable?: true; team?: true };

// Agents and Team boards have their own runtimes. Missing harness capabilities
// on these surfaces must not opt them into the legacy Pi command set.
export function hasSessionFeature(session: FeatureSource | null | undefined, feature: ConversationFeature): boolean {
  if (!session || session.team) {
    return false;
  }
  if (session.durable) {
    return AGENT_CONVERSATION_FEATURES.includes(feature);
  }
  return (session.features ?? LEGACY_SESSION_FEATURES).includes(feature);
}
