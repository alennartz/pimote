import type { ExternalHarness } from '@pimote/sdk/pimote';
import { LEGACY_SESSION_FEATURES } from '../../shared/dist/index.js';
import type { HarnessModelInfo, ConversationFeature, SessionHarnessDescriptor } from '../../shared/dist/index.js';

export const NATIVE_SESSION_FEATURES: ReadonlyArray<ConversationFeature> = [...LEGACY_SESSION_FEATURES, 'pimoteNewSession', 'manualCompaction', 'switchHarness', 'handoff'];
export const NATIVE_HARNESS_ID = 'pi';
export const EXTERNAL_BASE_FEATURES: ReadonlyArray<ConversationFeature> = ['cancel', 'pimoteNewSession', 'queuedPrompts', 'manualCompaction', 'switchHarness', 'handoff'];

export function describeHarnesses(
  harnesses: ReadonlyArray<ExternalHarness> = [],
  modelsByHarness?: ReadonlyMap<string, ReadonlyArray<HarnessModelInfo>>,
  defaultHarnessId?: string,
): Array<SessionHarnessDescriptor> {
  const hasExplicitDefault = defaultHarnessId === NATIVE_HARNESS_ID || harnesses.some((harness) => harness.id === defaultHarnessId);
  const resolvedDefaultId = hasExplicitDefault ? defaultHarnessId : NATIVE_HARNESS_ID;

  const piModels = modelsByHarness?.get(NATIVE_HARNESS_ID);
  const piDescriptor: SessionHarnessDescriptor = {
    id: NATIVE_HARNESS_ID,
    label: 'Pi',
    icon: 'pi',
    features: NATIVE_SESSION_FEATURES,
  };
  if (resolvedDefaultId === NATIVE_HARNESS_ID) {
    piDescriptor.default = true;
  }
  if (piModels !== undefined) {
    piDescriptor.models = [...piModels];
  }

  return [
    piDescriptor,
    ...harnesses.map((harness): SessionHarnessDescriptor => {
      const descriptor: SessionHarnessDescriptor = {
        id: harness.id,
        label: harness.label,
        features: typeof harness.deleteConversation === 'function' ? [...EXTERNAL_BASE_FEATURES, 'delete' as const] : EXTERNAL_BASE_FEATURES,
      };
      if (harness.icon) {
        descriptor.icon = harness.icon;
      }
      if (resolvedDefaultId === harness.id) {
        descriptor.default = true;
      }
      const models = modelsByHarness?.get(harness.id);
      if (models !== undefined) {
        descriptor.models = [...models];
      }
      return descriptor;
    }),
  ];
}
