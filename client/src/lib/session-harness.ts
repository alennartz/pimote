import type { ServerCapabilitiesEvent, SessionState } from '@pimote/shared';

export type SessionHarness = NonNullable<ServerCapabilitiesEvent['harnesses']>[number];

type HarnessIdentity = Pick<SessionState, 'harnessId' | 'harnessLabel'>;

export function getHarnessLabel(session: HarnessIdentity): string {
  return session.harnessLabel ?? session.harnessId ?? 'Pi';
}

export function supportsPiControls(session: HarnessIdentity | null | undefined): boolean {
  return session?.harnessId === undefined;
}

export function supportsModelPicker(session: (HarnessIdentity & Pick<SessionState, 'model'>) | null | undefined): boolean {
  return supportsPiControls(session) || Boolean(session?.model);
}
