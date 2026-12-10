import { LEGACY_SESSION_FEATURES } from '@pimote/shared';
import type { SessionFeature, SessionHarnessDescriptor, SessionState } from '@pimote/shared';

export type SessionHarness = SessionHarnessDescriptor;

type HarnessIdentity = Pick<SessionState, 'harnessId' | 'harnessLabel'>;

export function getHarnessLabel(session: HarnessIdentity): string {
  return session.harnessLabel ?? session.harnessId ?? 'Pi';
}

export function hasSessionFeature(session: Pick<SessionState, 'features'> | null | undefined, feature: SessionFeature): boolean {
  return !!session && (session.features ?? LEGACY_SESSION_FEATURES).includes(feature);
}
