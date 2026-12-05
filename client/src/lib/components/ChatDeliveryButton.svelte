<script lang="ts">
  import type { ChatDelivery } from '@pimote/shared';
  import { isMobileViewport } from '$lib/mobile-viewport.svelte.js';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import * as Popover from '$lib/components/ui/popover/index.js';
  import Send from '@lucide/svelte/icons/send';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';

  let {
    disabled,
    streaming,
    alternate,
    draft,
    imageCount,
    onsubmit,
  }: {
    disabled: boolean;
    streaming: boolean;
    alternate?: Exclude<ChatDelivery, 'steer'>;
    draft: string;
    imageCount: number;
    onsubmit: (delivery: ChatDelivery) => void;
  } = $props();

  const nudgeKey = 'pimote:chat-delivery-nudge';
  const mobile = $derived(isMobileViewport());
  const title = $derived(streaming ? 'Steer' : 'Send');
  const alternateLabel = $derived(alternate === 'followUp' ? 'Follow up' : 'With next message');
  let open = $state(false);
  let nudge = $state(false);
  let primary: HTMLButtonElement | undefined = $state();
  let touch: { id: number; x: number; y: number } | undefined;
  let suppressClick = false;

  $effect(() => {
    if (!mobile || disabled || !alternate) return;
    try {
      if (localStorage.getItem(nudgeKey)) return;
      localStorage.setItem(nudgeKey, '1');
      nudge = true;
    } catch {
      // Storage can be unavailable in private browsing.
    }
  });

  $effect(() => {
    if (disabled) open = false;
  });

  function submitAlternate(): void {
    if (!alternate || disabled) return;
    open = false;
    onsubmit(alternate);
  }

  function onPointerDown(event: PointerEvent): void {
    suppressClick = false;
    touch = mobile && alternate && event.pointerType === 'touch' ? { id: event.pointerId, x: event.clientX, y: event.clientY } : undefined;
    event.preventDefault();
  }

  function onPointerUp(event: PointerEvent): void {
    if (!touch || touch.id !== event.pointerId) return;
    const up = touch.y - event.clientY;
    const sideways = Math.abs(touch.x - event.clientX);
    touch = undefined;
    if (Math.abs(up) < 12 && sideways < 12) return;
    suppressClick = true;
    if (up >= 24 && up > sideways) open = true;
  }

  function onContextMenu(event: MouseEvent): void {
    if (!mobile || !alternate || disabled) return;
    event.preventDefault();
    suppressClick = event.detail !== 0 || touch !== undefined;
    touch = undefined;
    open = true;
  }

  function onClick(event: MouseEvent): void {
    if (open || (suppressClick && event.detail !== 0)) return;
    onsubmit('steer');
  }

  function returnFocus(event: Event): void {
    event.preventDefault();
    if (!disabled) primary?.focus({ preventScroll: true });
  }
</script>

<div
  class="absolute right-1.5 bottom-1.5 flex items-stretch rounded-lg {disabled
    ? 'text-muted-foreground'
    : streaming
      ? 'bg-status-streaming text-primary-foreground'
      : 'bg-primary text-primary-foreground'}"
>
  <button
    bind:this={primary}
    type="button"
    class="relative flex items-center justify-center rounded-lg p-1.5 transition-colors enabled:hover:bg-black/10 enabled:active:bg-black/20 disabled:cursor-not-allowed disabled:opacity-50"
    class:touch-none={mobile && Boolean(alternate)}
    class:rounded-r-none={!mobile && Boolean(alternate)}
    onpointerdown={onPointerDown}
    onpointerup={onPointerUp}
    onpointercancel={() => (touch = undefined)}
    oncontextmenu={onContextMenu}
    onclick={onClick}
    {disabled}
    {title}
    aria-label={title}
  >
    <span class:nudge={nudge && mobile && Boolean(alternate)} onanimationend={() => (nudge = false)}>
      {#if streaming}<MessageSquare class="size-5" aria-hidden="true" />{:else}<Send class="size-5" aria-hidden="true" />{/if}
    </span>
  </button>
  {#if alternate}
    {#if mobile}
      <Dialog.Root bind:open>
        <Dialog.Trigger
          {disabled}
          class="focus:bg-background focus:text-foreground sr-only focus:not-sr-only focus:absolute focus:right-0 focus:bottom-full focus:mb-2 focus:w-max focus:rounded-md focus:px-3 focus:py-2"
        >
          Message delivery options
        </Dialog.Trigger>
        <Dialog.Content
          showCloseButton={false}
          onCloseAutoFocus={returnFocus}
          class="inset-x-0 top-auto bottom-0 w-full max-w-none translate-x-0 translate-y-0 rounded-t-xl rounded-b-none pb-[max(env(safe-area-inset-bottom),1rem)] motion-reduce:animate-none sm:max-w-none"
        >
          <Dialog.Title>Message delivery</Dialog.Title>
          <Dialog.Description class="sr-only">Choose when to deliver this message.</Dialog.Description>
          <div class="border-border bg-muted/40 text-muted-foreground min-w-0 rounded-lg border px-3 py-2 text-xs">
            {#if draft.trim()}
              <p class="line-clamp-3 [overflow-wrap:anywhere] whitespace-pre-wrap">{draft.trim()}</p>
            {/if}
            {#if imageCount}
              <p>{imageCount} {imageCount === 1 ? 'image' : 'images'} attached</p>
            {/if}
          </div>
          <button
            type="button"
            class="bg-secondary hover:bg-accent focus-visible:ring-ring min-h-11 rounded-lg px-3 text-left font-medium focus-visible:ring-2"
            onclick={submitAlternate}
            {disabled}
          >
            {alternateLabel}
          </button>
        </Dialog.Content>
      </Dialog.Root>
    {:else}
      <Popover.Root bind:open>
        <Popover.Trigger
          {disabled}
          aria-label="Message delivery options"
          title="Message delivery options"
          class="flex items-center justify-center rounded-r-lg border-l border-current/25 px-1 transition-colors enabled:hover:bg-black/10 enabled:active:bg-black/20 disabled:opacity-50"
        >
          <ChevronDown class="size-3.5" aria-hidden="true" />
        </Popover.Trigger>
        <Popover.Content side="top" align="end" class="p-1">
          <button
            type="button"
            class="hover:bg-accent focus-visible:bg-accent flex w-full items-center justify-between gap-4 rounded-md px-2 py-1.5 text-left text-sm"
            onclick={submitAlternate}
            {disabled}
            aria-label={alternateLabel}
            aria-keyshortcuts={alternate === 'followUp' ? 'Alt+Enter' : 'Control+Enter Meta+Enter'}
          >
            {alternateLabel}<kbd class="text-muted-foreground text-xs" aria-hidden="true">{alternate === 'followUp' ? 'Alt/Option+Enter' : 'Ctrl/⌘+Enter'}</kbd>
          </button>
        </Popover.Content>
      </Popover.Root>
    {/if}
  {/if}
</div>

<style>
  @media (prefers-reduced-motion: no-preference) {
    .nudge {
      animation: swipe-nudge 600ms ease-in-out 450ms both;
    }
  }

  @keyframes swipe-nudge {
    0%,
    100% {
      transform: translateY(0);
    }
    45% {
      transform: translateY(-4px);
    }
  }
</style>
