<script lang="ts">
  import { untrack } from 'svelte';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { getHarnessLabel, hasConversationFeature } from '#lib/conversation-harness.js';
  import UnifiedModelPicker, { type UnifiedModelSelection } from './UnifiedModelPicker.svelte';
  import SwitchHarnessDialog from './SwitchHarnessDialog.svelte';
  import type { ConversationHarnessDescriptor, ConversationState } from '@pimote/shared';

  type AvailableModel = NonNullable<ConversationState['model']>;

  interface PendingHarnessSwitch {
    conversationId: string;
    fromHarnessId: string;
    fromHarnessLabel: string;
    fromModel?: string;
    toHarnessId: string;
    toHarnessLabel: string;
    toProvider: string;
    toModelId: string;
    toModel: string;
  }

  let { variant = 'inline' }: { variant?: 'inline' | 'pane' } = $props();

  let models: AvailableModel[] = $state([]);
  let loading = $state(false);
  let changeError = $state<string>();
  let pendingSwitch = $state<PendingHarnessSwitch | null>(null);
  let switchError = $state<string>();
  let fetchController: AbortController | null = null;

  const conversation = $derived(conversationRegistry.viewedConversation);
  const canSwitchHarness = $derived(!conversationRegistry.viewedSubagentAttachment && !conversation?.durable);
  const switchBusy = $derived((pendingSwitch ? conversationRegistry.conversations[pendingSwitch.conversationId] : conversation)?.isSwitchingHarness === true);
  const activeModel = $derived(conversation?.model);
  const activeHarnessId = $derived(conversation?.harnessId ?? 'pi');
  const activeHarnessLabel = $derived(conversation ? getHarnessLabel(conversation) : 'Pi');
  const streamingLock = $derived(conversation?.isStreaming === true && !hasConversationFeature(conversation, 'configureWhileRunning'));
  const modelTitle = $derived(streamingLock ? 'Cannot change models while streaming' : activeModel ? `${activeModel.provider}/${activeModel.name}` : 'No model selected');

  const effectiveHarnesses = $derived.by(() => {
    const catalog = canSwitchHarness ? serverCapabilities.harnesses : serverCapabilities.harnesses.filter((harness) => harness.id === activeHarnessId);
    if (catalog.some((harness) => harness.id === activeHarnessId)) {
      return catalog;
    }
    const fallback: ConversationHarnessDescriptor = {
      id: activeHarnessId,
      label: activeHarnessLabel,
      models,
    };
    return [fallback, ...catalog];
  });

  $effect(() => {
    void conversation?.conversationId;
    void activeHarnessId;
    untrack(() => {
      fetchController?.abort();
      fetchController = null;
      models = [];
      loading = false;
      changeError = undefined;
    });
    return () => {
      fetchController?.abort();
      fetchController = null;
    };
  });

  function handleOpen() {
    const conversationId = conversation?.conversationId;
    if (!conversationId) return;
    changeError = undefined;
    fetchController?.abort();
    const controller = new AbortController();
    fetchController = controller;
    void fetchModels(conversationId, controller.signal);
  }

  async function fetchModels(conversationId: string, signal: AbortSignal) {
    loading = true;
    try {
      for (const catalog of ['snapshot', 'refresh'] as const) {
        const res = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'get_available_models', catalog });
        if (signal.aborted) return;
        const list = res.success && (res.data as { models?: unknown } | undefined)?.models;
        if (Array.isArray(list)) models = list;
      }
    } catch {
      // Keep the last usable list if the refresh fails.
    } finally {
      if (!signal.aborted) loading = false;
    }
  }

  async function selectSameHarnessModel(conversationId: string, model: AvailableModel) {
    const refreshMetadata = hasConversationFeature(conversation, 'conversationMetadata');
    changeError = undefined;
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, {
        type: 'set_model',
        provider: model.provider,
        modelId: model.id,
      });
      if (!response.success) {
        changeError = response.error || 'Could not change model';
      } else if (refreshMetadata) {
        void conversationRegistry
          .sendSurfaceCommand(conversationId, { type: 'get_conversation_meta' })
          .catch((error) => console.error('Failed to refresh conversation metadata:', error));
      }
    } catch (error) {
      changeError = (error instanceof Error && error.message) || 'Could not change model';
    }
  }

  async function switchEmptyDraftHarness(conversationId: string, selection: UnifiedModelSelection) {
    changeError = undefined;
    try {
      await conversationRegistry.switchHarness(conversationId, {
        harnessId: selection.harnessId,
        ...(selection.provider ? { provider: selection.provider } : {}),
        ...(selection.modelId ? { modelId: selection.modelId } : {}),
      });
    } catch (error) {
      changeError = (error instanceof Error && error.message) || 'Could not switch harness';
    }
  }

  function handleSelect(selection: UnifiedModelSelection | null) {
    const conversationId = conversation?.conversationId;
    if (!selection || !conversationId || streamingLock || switchBusy) return;

    if (selection.harnessId === activeHarnessId) {
      void selectSameHarnessModel(conversationId, {
        provider: selection.provider,
        id: selection.modelId,
        name: selection.name,
      });
      return;
    }

    const isEmptyDraft =
      conversation?.transcriptLoaded &&
      !conversation.isRestoring &&
      conversation.messageCount === 0 &&
      conversation.messages.length === 0 &&
      !conversation.isStreaming &&
      !conversation.streamingMessage;
    if (isEmptyDraft) {
      void switchEmptyDraftHarness(conversationId, selection);
      return;
    }

    switchError = undefined;
    pendingSwitch = {
      conversationId,
      fromHarnessId: activeHarnessId,
      fromHarnessLabel: activeHarnessLabel,
      fromModel: activeModel?.name,
      toHarnessId: selection.harnessId,
      toHarnessLabel: selection.harnessLabel,
      toProvider: selection.provider,
      toModelId: selection.modelId,
      toModel: selection.name,
    };
  }

  async function confirmSwitch(compactionPrompt: string) {
    const target = pendingSwitch;
    if (!target || switchBusy) return;
    switchError = undefined;
    try {
      await conversationRegistry.switchHarness(target.conversationId, {
        harnessId: target.toHarnessId,
        ...(target.toProvider ? { provider: target.toProvider } : {}),
        ...(target.toModelId ? { modelId: target.toModelId } : {}),
        ...(compactionPrompt.trim() ? { compactionPrompt: compactionPrompt.trim() } : {}),
      });
      pendingSwitch = null;
    } catch (error) {
      switchError = (error instanceof Error && error.message) || 'Could not switch harness';
    }
  }
</script>

<UnifiedModelPicker
  harnesses={effectiveHarnesses}
  liveModels={models}
  {activeHarnessId}
  selectedHarnessId={activeHarnessId}
  selectedProvider={activeModel?.provider}
  selectedModelId={activeModel?.id}
  selectedLabel={activeModel?.name ?? 'No model'}
  showSwitchCue={canSwitchHarness}
  {loading}
  disabled={streamingLock || switchBusy}
  title={modelTitle}
  {variant}
  error={changeError}
  onOpen={handleOpen}
  onSelect={handleSelect}
/>

{#if pendingSwitch}
  <SwitchHarnessDialog
    open={true}
    fromHarnessId={pendingSwitch.fromHarnessId}
    fromHarnessLabel={pendingSwitch.fromHarnessLabel}
    fromModel={pendingSwitch.fromModel}
    toHarnessId={pendingSwitch.toHarnessId}
    toHarnessLabel={pendingSwitch.toHarnessLabel}
    toModel={pendingSwitch.toModel}
    busy={switchBusy}
    error={switchError}
    onCancel={() => {
      if (!switchBusy) {
        pendingSwitch = null;
        switchError = undefined;
      }
    }}
    onConfirm={confirmSwitch}
  />
{/if}
