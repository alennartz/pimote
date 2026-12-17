<script lang="ts">
  import { tick } from 'svelte';
  import { AlertTriangle, Image, X } from '@lucide/svelte';
  import { managerDraft as draft } from '#lib/home/manager-draft.svelte.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { appsStore } from '#lib/stores/apps-store.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import ChatDeliveryButton from './ChatDeliveryButton.svelte';
  import ManagerToolbar from './ManagerToolbar.svelte';
  import ActiveSessionBar from './ActiveSessionBar.svelte';

  let input: HTMLTextAreaElement;
  let picker: HTMLInputElement;
  let reading = $state(0);
  const disabled = $derived(!draft.canSend || reading > 0);

  $effect(() => {
    if (!homeNavigation.focusManager) return;
    homeNavigation.focusManager = false;
    if (!isMobileViewport()) void tick().then(() => input?.focus());
  });

  function addImages(files?: FileList) {
    if (!files || draft.busy) return;
    for (const file of files) {
      if (!file.type.startsWith('image/')) continue;
      const reader = new FileReader();
      reading++;
      reader.onload = () => (draft.images = [...draft.images, reader.result as string]);
      reader.onloadend = () => reading--;
      reader.readAsDataURL(file);
    }
  }

  function keydown(event: KeyboardEvent) {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!disabled) void draft.submit();
  }
</script>

<ManagerToolbar />
<div class="flex min-h-0 flex-1 flex-col overflow-y-auto px-4">
  {#if !serverCapabilities.apps && appsStore.loaded && appsStore.sync.status === 'error'}
    <div class="border-destructive/40 bg-destructive/10 text-destructive mt-3 flex items-start gap-2 rounded-lg border px-3.5 py-2.5 text-sm" role="alert">
      <AlertTriangle class="mt-0.5 size-4 shrink-0" />
      <span>Apps are disabled, but existing routes can still be reachable. Cleanup will retry.</span>
    </div>
  {/if}
  <div class="flex-1"></div>
  <section class="mx-auto w-full max-w-[852px] py-4" aria-label="Ask Manager">
    <h1 class="mb-5 text-center text-[clamp(1.25rem,2vw,1.625rem)] font-medium tracking-[-0.035em]">What are we working on?</h1>
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="border-input bg-secondary focus-within:border-ring/70 rounded-[19px] border px-3 pt-[13px] pb-2.5 shadow-md transition-colors"
      ondragover={(event) => event.preventDefault()}
      ondrop={(event) => {
        event.preventDefault();
        addImages(event.dataTransfer?.files);
      }}
    >
      {#if draft.error}<p class="text-destructive mb-2 text-sm" role="alert">{draft.error}</p>{/if}
      {#if draft.images.length}
        <div class="mb-2 flex flex-wrap gap-2">
          {#each draft.images as src, i (i)}
            <button class="relative" type="button" disabled={draft.busy} aria-label="Remove image" onclick={() => (draft.images = draft.images.filter((_, index) => index !== i))}>
              <img {src} alt="Staged" class="size-16 rounded-lg object-cover" />
              <X class="bg-background absolute -top-1 -right-1 size-5 rounded-full p-0.5" />
            </button>
          {/each}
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
        onpaste={(event) => addImages(event.clipboardData?.files)}></textarea>
      <div class="relative flex min-h-9 items-center justify-between">
        <input
          type="file"
          multiple
          accept="image/*"
          hidden
          bind:this={picker}
          onchange={() => {
            addImages(picker.files ?? undefined);
            picker.value = '';
          }}
        />
        <button
          type="button"
          class="text-muted-foreground hover:bg-background hover:text-foreground grid size-9 cursor-pointer place-items-center rounded-lg"
          aria-label="Attach image"
          title="Attach image"
          disabled={draft.busy}
          onclick={() => picker.click()}
        >
          <Image class="size-[17px]" />
        </button>
        {#if draft.busy}<span role="status" class="text-muted-foreground mr-3 ml-auto text-xs max-md:mr-12">Sending…</span>{/if}
        <ChatDeliveryButton {disabled} streaming={false} draft={draft.text} imageCount={draft.images.length} onsubmit={() => void draft.submit()} />
      </div>
    </div>
  </section>
  <div class="flex-[1.4]"></div>
</div>
<div class="pb-[env(safe-area-inset-bottom)]"><ActiveSessionBar /></div>
