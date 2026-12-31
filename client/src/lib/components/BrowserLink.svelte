<script lang="ts">
  import { resolve } from '$app/paths';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import PanelsTopLeft from '@lucide/svelte/icons/panels-top-left';
  import ArrowUpRight from '@lucide/svelte/icons/arrow-up-right';
  import BrowserPreview from '#lib/browser/BrowserPreview.svelte';
  import { conversationRegistry, subagentPathKey } from '#lib/stores/conversation-registry.svelte.js';
  import { conversationBrowsers } from '#lib/stores/conversation-browsers.svelte.js';

  let { preview = false }: { preview?: boolean } = $props();
  const mobile = $derived(isMobileViewport());
  const label = $derived(mobile ? 'Open live browser' : 'Open live browser in a new tab');
  const directory = $derived(conversationBrowsers.current);
  const child = $derived(conversationRegistry.viewedSubagentAttachment);
  const name = $derived.by(() => {
    if (!directory || directory.conversationId !== conversationRegistry.viewedConversationId) return;
    if (child) return directory.children?.[subagentPathKey(child.path)];
    return directory.names.includes('root') ? 'root' : directory.names[0];
  });
  let expanded = $state(false);
</script>

{#if directory && name}
  <a
    href={resolve(`/browser/[conversationId]#name=${encodeURIComponent(name)}${mobile ? '' : '&from=' + rotation.feedbackTab}`, { conversationId: directory.conversationId })}
    target={mobile ? undefined : '_blank'}
    rel={mobile ? undefined : 'noopener noreferrer'}
    title={preview ? undefined : label}
    aria-label={label}
    data-browser-preview={preview || undefined}
    class={preview
      ? 'border-border bg-secondary absolute right-[calc(100%+var(--composer-side-gap))] bottom-0 z-20 flex size-[126px] flex-col rounded-[15px] border shadow-md hover:border-emerald-500 focus-visible:border-emerald-500'
      : 'text-foreground hover:bg-accent inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-md px-2 text-xs max-md:size-10 md:border md:border-emerald-500/25 md:bg-emerald-500/10'}
    onmouseenter={() => (expanded = true)}
    onmouseleave={() => (expanded = false)}
    onfocus={(event) => (expanded = event.currentTarget.matches(':focus-visible'))}
    onblur={() => (expanded = false)}
    onkeydown={(event) => {
      if (event.key === 'Escape') expanded = false;
    }}
  >
    {#if preview}
      <BrowserPreview {directory} {name} {expanded} />
    {:else}
      <PanelsTopLeft class="size-4" />
      <span class="hidden md:inline @max-2xl:md:hidden">Browser</span>
      <span class="size-1.5 rounded-full bg-emerald-500" aria-hidden="true"></span>
      {#if !mobile}<ArrowUpRight class="text-muted-foreground size-3.5 @max-2xl:hidden" />{/if}
    {/if}
  </a>
{/if}
