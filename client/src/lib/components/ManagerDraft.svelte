<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { managerDraft as draft } from '#lib/home/manager-draft.svelte.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import ChatDeliveryButton from './ChatDeliveryButton.svelte';

  let { children }: { children?: Snippet } = $props();
  let input = $state<HTMLTextAreaElement>();

  const disabled = $derived(!draft.canSend);

  $effect(() => {
    if (isMobileViewport() || !homeNavigation.focusManager) return;
    homeNavigation.focusManager = false;
    void tick().then(() => input?.focus());
  });

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!disabled) void draft.submit();
  }
</script>

<div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
  <div class="flex-1"></div>
  <section class="mx-auto w-full max-w-[852px] py-4" aria-label="Ask Manager">
    <h1 class="mb-5 text-center text-[clamp(1.25rem,2vw,1.625rem)] font-medium tracking-[-0.035em] max-md:hidden">What are we working on?</h1>
    <div class="border-input bg-secondary focus-within:border-ring/70 rounded-[19px] border px-3 pt-[13px] pb-2.5 shadow-md transition-colors">
      {#if draft.error}<p class="text-destructive mb-2 text-sm" role="alert">{draft.error}</p>{/if}

      <textarea
        bind:this={input}
        bind:value={draft.text}
        readonly={draft.busy}
        rows="2"
        aria-label="Message Manager"
        placeholder={connection.freshProfile ? 'Ask Manager how to get started…' : 'Ask Manager…'}
        class="placeholder:text-muted-foreground block [field-sizing:content] max-h-[min(32dvh,200px)] min-h-[68px] w-full resize-none px-1.5 py-0.5 text-base leading-[1.55] outline-none md:text-[15px]"
        onkeydown={keydown}></textarea>
      <div class="relative flex min-h-9 items-center justify-between">
        <button
          type="button"
          class="text-muted-foreground hover:text-foreground px-1.5 text-sm"
          disabled={!connection.ready || !connection.managerRoot || draft.busy}
          onclick={() => void draft.open()}
        >
          Open Manager
        </button>
        {#if draft.busy}<span role="status" class="text-muted-foreground mr-3 ml-auto text-xs max-md:mr-12">Sending…</span>{/if}
        <ChatDeliveryButton {disabled} primaryAction="send" draft={draft.text} attachmentCount={draft.files.items.length} onsubmit={() => void draft.submit()} />
      </div>
    </div>
  </section>
  {#if children}
    <div class="-mx-1 flex min-h-12 flex-[1.4] items-end gap-3 pb-3 has-[nav]:min-h-40">
      {@render children()}
    </div>
  {:else}
    <div class="flex-[1.4]"></div>
  {/if}
</div>
