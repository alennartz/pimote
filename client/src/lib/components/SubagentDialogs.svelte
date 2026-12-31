<script lang="ts">
  import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
  import { conversationRegistry, type SubagentViewClosedNotice } from '#lib/stores/conversation-registry.svelte.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';

  const rootConversationId = $derived(conversationRegistry.viewedConversationId);
  const request = $derived(rootConversationId ? conversationRegistry.getPendingSubagentResurrection(rootConversationId) : null);
  let notice = $state<SubagentViewClosedNotice | null>(null);
  let busy = $state(false);
  let error = $state('');
  let savedConversationId = $state('');
  let localId = $state('');
  let task = $state('');
  let model = $state('');
  let thinkingLevel = $state('');

  $effect(() => {
    const conversationId = rootConversationId;
    notice = null;
    if (!conversationId) return;
    return conversationRegistry.onSubagentViewClosed((closed) => {
      if (closed.rootConversationId === conversationId && closed.reason === 'unavailable') notice = closed;
    });
  });

  $effect(() => {
    if (!notice) return;
    const timer = setTimeout(() => (notice = null), 10_000);
    return () => clearTimeout(timer);
  });

  function splitModelThinking(reference: string): { model: string; level: string } {
    const colon = reference.lastIndexOf(':');
    const suffix = reference.slice(colon + 1);
    return colon > 0 && MODEL_THINKING_LEVELS.some((level) => level === suffix) ? { model: reference.slice(0, colon), level: suffix } : { model: reference, level: '' };
  }

  $effect(() => {
    if (!request) return;
    const saved = request.resurrection;
    const reference = splitModelThinking((saved?.model ?? request.node?.model ?? '').trim());
    savedConversationId = saved?.savedConversationId ?? request.node?.conversationId ?? '';
    localId = request.path.at(-1) ?? '';
    task = '';
    model = reference.model;
    thinkingLevel = reference.level;
    error = '';
  });

  function dismissResurrection(): void {
    if (request && !busy) conversationRegistry.clearPendingSubagentResurrection(request.rootConversationId, request.path);
  }

  async function resurrect(): Promise<void> {
    const current = request;
    if (!current || busy || !savedConversationId.trim() || !localId.trim() || !task.trim()) return;
    const reference = model.trim();
    const override = reference && thinkingLevel ? `${splitModelThinking(reference).model}:${thinkingLevel}` : reference;
    busy = true;
    error = '';
    try {
      const response = await conversationRegistry.resurrectSubagent({
        rootConversationId: current.rootConversationId,
        savedConversationId: savedConversationId.trim(),
        parentPath: current.path.slice(0, -1),
        localId: localId.trim(),
        task: task.trim(),
        ...(override ? { model: override } : {}),
      });
      if (response.success) conversationRegistry.clearPendingSubagentResurrection(current.rootConversationId, current.path);
      else if (current === request) error = response.error || 'Unable to resurrect the child conversation.';
    } catch {
      if (current === request) error = 'Unable to resurrect the child conversation.';
    } finally {
      busy = false;
    }
  }
</script>

{#if notice}
  <div
    class="bg-popover text-popover-foreground border-warning/40 fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-1/2 z-[80] flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 items-center gap-3 rounded-xl border px-3 py-2 text-sm shadow-lg"
    role="status"
  >
    <p class="min-w-0 [overflow-wrap:anywhere]"><strong>{notice.path.join('/')}</strong> is no longer available.</p>
    <Button variant="link" size="xs" onclick={() => (notice = null)}>Dismiss</Button>
  </div>
{/if}

{#if request}
  <Dialog.Root open onOpenChange={(open) => !open && dismissResurrection()}>
    <Dialog.Content showCloseButton={false} class="z-[70] sm:max-w-md" overlayClass="z-[70]">
      <Dialog.Title>Resurrect child conversation</Dialog.Title>
      <Dialog.Description>Restore the saved conversation under its parent path.</Dialog.Description>
      <div class="grid gap-2">
        <label class="field-label">Saved conversation ID<Input bind:value={savedConversationId} aria-label="Saved conversation ID" /></label>
        <label class="field-label">Local ID<Input bind:value={localId} aria-label="Local ID" /></label>
        <label class="field-label">Task<textarea class="field-textarea" bind:value={task} aria-label="Task"></textarea></label>
        <label class="field-label">Model <span class="text-muted-foreground normal-case">(optional)</span><Input bind:value={model} aria-label="Model" /></label>
        <label class="field-label">
          Thinking level
          {#if !model.trim()}<span class="text-muted-foreground normal-case">(requires a model ID)</span>{/if}
          <select
            class="field-select border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-8 rounded-lg border px-2.5 text-base outline-none focus-visible:ring-3 disabled:opacity-50 md:text-sm"
            aria-label="Thinking level"
            bind:value={thinkingLevel}
            disabled={!model.trim()}
          >
            <option value="">No override</option>
            {#each MODEL_THINKING_LEVELS as level (level)}
              <option value={level}>{level.charAt(0).toUpperCase() + level.slice(1)}</option>
            {/each}
          </select>
        </label>
      </div>
      {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
      <div class="flex justify-end gap-2">
        <Button variant="outline" size="sm" class="max-md:min-h-11" disabled={busy} onclick={dismissResurrection}>Cancel</Button>
        <Button size="sm" class="max-md:min-h-11" disabled={busy || !savedConversationId.trim() || !localId.trim() || !task.trim()} onclick={() => void resurrect()}>
          Resurrect
        </Button>
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}

<style>
  .field-label {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.65rem;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .field-label :global([data-slot='input']),
  .field-select,
  .field-textarea {
    display: block;
    width: 100%;
    margin-top: 0.25rem;
    text-transform: none;
    letter-spacing: normal;
  }
  .field-textarea {
    min-height: 5rem;
    resize: vertical;
    border: 1px solid var(--input);
    border-radius: var(--radius-lg);
    background: transparent;
    color: var(--foreground);
    padding: 0.4rem 0.625rem;
    font-size: 0.875rem;
    line-height: 1.4;
    outline: none;
  }
  .field-textarea:focus-visible {
    border-color: var(--ring);
    box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 50%, transparent);
  }
</style>
