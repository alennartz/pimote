import type { ExternalHarness } from '@pimote/sdk/pimote';
import { LEGACY_CONVERSATION_FEATURES } from '../../shared/dist/index.js';
import type { HarnessModelInfo, ConversationFeature, ConversationHarnessDescriptor } from '../../shared/dist/index.js';

export const NATIVE_CONVERSATION_FEATURES: ReadonlyArray<ConversationFeature> = [
  ...LEGACY_CONVERSATION_FEATURES,
  'pimoteNewConversation',
  'manualCompaction',
  'switchHarness',
  'handoff',
];
export const NATIVE_HARNESS_ID = 'pi';
export const EXTERNAL_BASE_FEATURES: ReadonlyArray<ConversationFeature> = ['cancel', 'pimoteNewConversation', 'queuedPrompts', 'manualCompaction', 'switchHarness', 'handoff'];

export function describeHarnesses(
  harnesses: ReadonlyArray<ExternalHarness> = [],
  modelsByHarness?: ReadonlyMap<string, ReadonlyArray<HarnessModelInfo>>,
  defaultHarnessId?: string,
): Array<ConversationHarnessDescriptor> {
  const hasExplicitDefault = defaultHarnessId === NATIVE_HARNESS_ID || harnesses.some((harness) => harness.id === defaultHarnessId);
  const resolvedDefaultId = hasExplicitDefault ? defaultHarnessId : NATIVE_HARNESS_ID;

  const piModels = modelsByHarness?.get(NATIVE_HARNESS_ID);
  const piDescriptor: ConversationHarnessDescriptor = {
    id: NATIVE_HARNESS_ID,
    label: 'Pi',
    icon: 'pi',
    features: NATIVE_CONVERSATION_FEATURES,
  };
  if (resolvedDefaultId === NATIVE_HARNESS_ID) {
    piDescriptor.default = true;
  }
  if (piModels !== undefined) {
    piDescriptor.models = [...piModels];
  }

  return [
    piDescriptor,
    ...harnesses.map((harness): ConversationHarnessDescriptor => {
      const descriptor: ConversationHarnessDescriptor = {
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
