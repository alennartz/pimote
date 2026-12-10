import type { ExternalHarness } from '@pimote/sdk/pimote';
import { LEGACY_SESSION_FEATURES } from '../../shared/dist/index.js';
import type { SessionFeature, SessionHarnessDescriptor } from '../../shared/dist/index.js';

export const NATIVE_SESSION_FEATURES: ReadonlyArray<SessionFeature> = [...LEGACY_SESSION_FEATURES, 'pimoteNewSession'];
export const NATIVE_HARNESS_ID = 'pi';
export const EXTERNAL_BASE_FEATURES: ReadonlyArray<SessionFeature> = ['cancel', 'pimoteNewSession', 'queuedPrompts'];

export function describeHarnesses(harnesses: ReadonlyArray<ExternalHarness> = []): Array<SessionHarnessDescriptor> {
  return [
    { id: NATIVE_HARNESS_ID, label: 'Pi', default: true, features: NATIVE_SESSION_FEATURES },
    ...harnesses.map(({ id, label }) => ({ id, label, features: EXTERNAL_BASE_FEATURES })),
  ];
}
