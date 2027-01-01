import { BACKGROUND_CONTEXT as ctx } from '@earendil-works/chord/context';
import type { ModelThinkingLevel } from '@earendil-works/pi-ai';
import { clampThinkingLevel, getSupportedThinkingLevels } from '@earendil-works/pi-ai/models';
import type { Models } from '@earendil-works/pi-ai/models';
import { configure, defineDoc, ROOT_CONVERSATION_ID } from '@earendil-works/pi-durable';
import type { Harness, ModelRef } from '@earendil-works/pi-durable';
import type { AgentRuntime } from 'p-agents';
import { mapModel } from '../model-catalog.js';

type Selection = { model: ModelRef; thinkingLevel: ModelThinkingLevel };

// The root's live configuration may be a temporary voice override, including after a crash.
const preferences = defineDoc<{ selection: Selection | null }>({
  kind: 'pimote.directChatSettings',
  version: 1,
  scope: 'session',
  initial: () => ({ selection: null }),
  checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 32,
});

async function available(models: Models, { provider, modelId }: ModelRef) {
  const model = (await models.getAvailable(provider)).find((entry) => entry.provider === provider && entry.id === modelId);
  return model && (await models.getAuth(model)) ? model : undefined;
}

export class AgentRunSettings {
  private voice?: AbortSignal;

  private constructor(
    private readonly harness: Harness,
    readonly models: Models,
    private readonly defaults: Selection,
    private current: Selection,
  ) {}

  static async load(harness: Harness, models: Models, configuration: AgentRuntime['configuration']) {
    const defaults = { model: configuration.model, thinkingLevel: configuration.thinkingLevel ?? 'off' };
    const saved = (await harness.snapshot(preferences, ctx))?.selection;
    if (saved) {
      const model = await available(models, saved.model).catch(() => undefined);
      if (model) {
        return new AgentRunSettings(harness, models, defaults, { model: saved.model, thinkingLevel: clampThinkingLevel(model, saved.thinkingLevel) });
      }
      // Removing a provider must not lock the user out of the chat or its picker.
      await harness.commit(async (tx) => {
        (await tx.doc(preferences)).selection = null;
      }, ctx);
    }
    return new AgentRunSettings(harness, models, defaults, defaults);
  }

  get selection() {
    return this.current;
  }

  get state() {
    const {
      model: { provider, modelId },
      thinkingLevel,
    } = this.current;
    const model = this.models.getModel(provider, modelId);
    return {
      model: mapModel(model) ?? { provider, id: modelId, name: modelId },
      thinkingLevel,
      availableThinkingLevels: model ? getSupportedThinkingLevels(model) : [],
    };
  }

  async setModel(provider: string, modelId: string) {
    const model = await available(this.models, { provider, modelId });
    if (!model) {
      throw new Error(`Agent model unavailable: ${provider}/${modelId}`);
    }
    await this.update(({ thinkingLevel }) => ({ model: { provider, modelId }, thinkingLevel: clampThinkingLevel(model, thinkingLevel) }));
  }

  async setThinkingLevel(level: string) {
    await this.update(({ model }) => {
      const entry = this.models.getModel(model.provider, model.modelId);
      const thinkingLevel = entry && getSupportedThinkingLevels(entry).find((candidate) => candidate === level);
      if (!thinkingLevel) {
        throw new Error(`Unsupported thinking level: ${level}`);
      }
      return { model: { ...model }, thinkingLevel };
    });
  }

  private async update(change: (previous: Selection) => Selection) {
    this.current = await this.harness.commit(async (tx) => {
      const doc = await tx.doc(preferences);
      const next = change(doc.selection ?? this.defaults);
      const { model, thinkingLevel } = this.defaults;
      doc.selection = next.model.provider === model.provider && next.model.modelId === model.modelId && next.thinkingLevel === thinkingLevel ? null : next;
      if (!this.voice || this.voice.aborted) {
        await configure(tx, ROOT_CONVERSATION_ID, next);
      }
      return next;
    }, ctx);
  }

  async useVoiceModel(override: Selection, signal: AbortSignal) {
    this.voice = signal;
    const change = this.harness.commit((tx) => configure(tx, ROOT_CONVERSATION_ID, override), ctx);
    // Queue restoration even if the call ends with the first commit still pending.
    signal.addEventListener(
      'abort',
      () => {
        void this.harness
          .commit(async (tx) => {
            const { selection } = await tx.doc(preferences);
            await configure(tx, ROOT_CONVERSATION_ID, selection ?? this.defaults);
          }, ctx)
          .catch((error: unknown) => console.error('[voice] Cannot restore Agent model', error));
      },
      { once: true },
    );
    await change;
  }
}
