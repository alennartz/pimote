<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import Paperclip from '@lucide/svelte/icons/paperclip';
  import FileTray from './FileTray.svelte';
  import { managerDraft as draft } from '#lib/home/manager-draft.svelte.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import CallInterpreterButton from './CallInterpreterButton.svelte';
  import ChatDeliveryButton from './ChatDeliveryButton.svelte';

  let { children }: { children?: Snippet } = $props();
  let input = $state<HTMLTextAreaElement>();
  let picker: HTMLInputElement;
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
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="border-input bg-secondary focus-within:border-ring/70 rounded-[19px] border px-3 pt-[13px] pb-2.5 shadow-md transition-colors"
      ondragover={(event) => event.preventDefault()}
      ondrop={(event) => {
        event.preventDefault();
        if (!draft.busy && event.dataTransfer?.files.length) draft.files.add(event.dataTransfer.files);
      }}
    >
      {#if draft.error}<p class="text-destructive mb-2 text-sm" role="alert">{draft.error}</p>{/if}
      {#if draft.files.items.length}
        <div class="pan-x mb-2 flex gap-2">
          <FileTray files={draft.files} {input} retry={() => void draft.submit()} disabled={draft.busy} />
        </div>
      {/if}
      <textarea
        bind:this={input}
        bind:value={draft.text}
        readonly={draft.busy}
        rows="2"
        aria-label="Message Manager"
        placeholder={connection.freshProfile ? 'Ask Manager how to get started…' : 'Ask Manager…'}
        class="placeholder:text-muted-foreground block [field-sizing:content] max-h-[min(32dvh,200px)] min-h-[68px] w-full resize-none px-1.5 py-0.5 text-base leading-[1.55] outline-none md:text-[15px]"
        onkeydown={keydown}
        onpaste={(event) => !draft.busy && draft.files.paste(event, event.currentTarget)}></textarea>
      <div class="relative flex min-h-9 items-center justify-between">
        <input
          type="file"
          multiple
          hidden
          bind:this={picker}
          onchange={() => {
            if (picker.files && !draft.busy) draft.files.add(picker.files);
            picker.value = '';
          }}
        />
        <button
          type="button"
          class="text-muted-foreground hover:bg-background hover:text-foreground grid size-9 cursor-pointer place-items-center rounded-lg"
          aria-label="Attach files"
          title="Attach files"
          disabled={draft.busy}
          onclick={() => picker.click()}
        >
          <Paperclip class="size-[17px]" />
        </button>
        {#if draft.busy}<span role="status" class="text-muted-foreground mr-3 ml-auto text-xs max-md:mr-12">Sending…</span>{/if}
        <ChatDeliveryButton {disabled} streaming={false} draft={draft.text} attachmentCount={draft.files.items.length} onsubmit={() => void draft.submit()} />
      </div>
    </div>
    {#if !isMobileViewport()}<CallInterpreterButton variant="home" />{/if}
  </section>
  {#if children}
    <div class="-mx-1 flex min-h-12 flex-[1.4] items-end gap-3 pb-3 has-[nav]:min-h-40">
      {@render children()}
    </div>
  {:else}
    <div class="flex-[1.4]"></div>
  {/if}
</div>
