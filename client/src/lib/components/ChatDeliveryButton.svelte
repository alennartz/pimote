<script lang="ts">
  import type { ChatDelivery } from '@pimote/shared';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import Send from '@lucide/svelte/icons/send';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ArrowUp from '@lucide/svelte/icons/arrow-up';
  import Check from '@lucide/svelte/icons/check';

  type Swipe = { id: number; x: number; y: number; right: number; bottom: number; delivery?: ChatDelivery; moved: boolean; visible: boolean };
  const REVEAL_DISTANCE = 6;
  const ROW_HEIGHT = 48;
  const MENU_GAP = 8;

  let {
    disabled,
    archived,
    streaming,
    deliveries = ['steer'],
    draft,
    attachmentCount,
    onsubmit,
  }: {
    disabled: boolean;
    archived?: boolean;
    streaming: boolean;
    deliveries?: ChatDelivery[];
    draft: string;
    attachmentCount: number;
    onsubmit: (delivery: ChatDelivery) => void;
  } = $props();

  const nudgeKey = 'pimote:chat-delivery-nudge';
  const mobile = $derived(isMobileViewport());
  const alternate = $derived(deliveries[1]);
  const options = $derived(deliveries.slice(1));
  const menuWidth = $derived(options.length > 1 ? 190 : 100);
  const deliveryLabel = (delivery: ChatDelivery): string => {
    if (archived) return 'Unarchive & send';
    if (delivery === 'steer') return streaming ? 'Steer' : 'Send';
    return delivery === 'followUp' ? 'Follow up' : 'With next message';
  };
  const title = $derived(deliveryLabel(deliveries[0]));
  let open = $state(false);
  let nudge = $state(false);
  let primary: HTMLButtonElement | undefined = $state();
  let swipe = $state<Swipe>();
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
    if (disabled || !mobile || !alternate) clearSwipe();
  });

  function submitOption(delivery: ChatDelivery): void {
    if (disabled) return;
    open = false;
    onsubmit(delivery);
  }

  function onPointerDown(event: PointerEvent): void {
    event.preventDefault();
    if (swipe || event.isPrimary === false) return;
    suppressClick = false;
    if (!mobile || !alternate || disabled || event.pointerType !== 'touch') return;
    const { top, right } = (event.currentTarget as HTMLElement).getBoundingClientRect();
    swipe = { id: event.pointerId, x: event.clientX, y: event.clientY, right, bottom: top - MENU_GAP, moved: false, visible: false };
    if (event.isTrusted) primary?.setPointerCapture(event.pointerId);
  }

  function updateSwipe(event: PointerEvent): void {
    if (swipe?.id !== event.pointerId) return;
    const up = swipe.y - event.clientY;
    const sideways = Math.abs(swipe.x - event.clientX);
    if (Math.abs(up) >= REVEAL_DISTANCE || sideways >= REVEAL_DISTANCE) swipe.moved = true;
    if (up >= REVEAL_DISTANCE && up >= sideways) swipe.visible = true;
    if (up < REVEAL_DISTANCE) swipe.visible = false;
    const row = Math.floor((swipe.bottom - event.clientY) / ROW_HEIGHT);
    const fromRight = swipe.right - event.clientX;
    swipe.delivery = swipe.visible && fromRight >= 0 && fromRight <= menuWidth ? options[row] : undefined;
  }

  function clearSwipe(): void {
    if (!swipe) return;
    suppressClick = true;
    swipe = undefined;
  }

  function onPointerUp(event: PointerEvent): void {
    if (swipe?.id !== event.pointerId) return;
    updateSwipe(event);
    const { moved, delivery } = swipe;
    swipe = undefined;
    suppressClick = moved;
    if (delivery && !disabled) onsubmit(delivery);
  }

  function onPointerCancel(event: PointerEvent): void {
    if (swipe?.id === event.pointerId) clearSwipe();
  }

  function onContextMenu(event: MouseEvent): void {
    if (!mobile || !alternate || disabled) return;
    event.preventDefault();
    if (swipe?.moved) return;
    if (swipe) clearSwipe();
    else suppressClick = event.detail !== 0;
    open = true;
  }

  function onClick(event: MouseEvent): void {
    if (open || (suppressClick && event.detail !== 0)) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    onsubmit(deliveries[0]);
  }

  function returnFocus(event: Event): void {
    event.preventDefault();
    if (!disabled) primary?.focus({ preventScroll: true });
  }
</script>

<div
  class="flex items-stretch rounded-lg max-md:absolute max-md:right-1.5 max-md:bottom-1.5 md:ml-1 md:min-h-[33px] {disabled && mobile
    ? 'text-muted-foreground'
    : streaming && !mobile
      ? 'bg-status-streaming text-primary-foreground'
      : 'bg-primary text-primary-foreground'}"
>
  <button
    bind:this={primary}
    type="button"
    class="relative flex items-center justify-center rounded-lg p-1.5 transition-colors enabled:hover:bg-black/10 enabled:active:bg-black/20 disabled:cursor-not-allowed disabled:opacity-50 md:px-3 md:text-xs md:font-semibold"
    class:touch-none={mobile && Boolean(alternate)}
    class:rounded-r-none={!mobile && Boolean(alternate)}
    onpointerdown={onPointerDown}
    onpointermove={updateSwipe}
    onpointerup={onPointerUp}
    onpointercancel={onPointerCancel}
    onlostpointercapture={onPointerCancel}
    oncontextmenu={onContextMenu}
    onclick={onClick}
    {disabled}
    {title}
    aria-label={title}
  >
    <span class:nudge={nudge && mobile && Boolean(alternate)} onanimationend={() => (nudge = false)}>
      {#if !mobile}{title}{:else}<Send class="size-5" aria-hidden="true" />{/if}
    </span>
  </button>
  {#if mobile && swipe?.visible}
    <div
      role="status"
      class="bg-popover text-popover-foreground ring-border pointer-events-none absolute right-0 bottom-full z-30 flex flex-col-reverse overflow-hidden rounded-xl shadow-lg ring-1"
      style:margin-bottom={MENU_GAP + 'px'}
      style:width={menuWidth + 'px'}
    >
      {#each options as delivery (delivery)}
        {@const armed = swipe.delivery === delivery}
        <div class="flex items-center gap-2 px-3 text-sm font-medium {armed ? 'bg-primary text-primary-foreground' : ''}" style:height={ROW_HEIGHT + 'px'}>
          {#if armed}<Check class="size-4" aria-hidden="true" />{:else}<ArrowUp class="size-4" aria-hidden="true" />{/if}
          <span aria-hidden="true">{delivery === 'nextTurn' && options.length === 1 ? 'Next' : deliveryLabel(delivery)}</span>
          <span class="sr-only">{deliveryLabel(delivery)}{armed ? '. Release to send.' : ''}</span>
        </div>
      {/each}
    </div>
  {/if}
  {#if alternate}
    {#if mobile}
      <Dialog.Root bind:open>
        <Dialog.Trigger
          {disabled}
          aria-label="Message delivery options"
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
            {#if attachmentCount}
              <p>{attachmentCount} {attachmentCount === 1 ? 'attachment' : 'attachments'}</p>
            {/if}
          </div>
          {#each options as delivery (delivery)}
            <button
              type="button"
              class="bg-secondary hover:bg-accent focus-visible:ring-ring min-h-11 rounded-lg px-3 text-left font-medium focus-visible:ring-2"
              onclick={() => submitOption(delivery)}
              {disabled}
            >
              {deliveryLabel(delivery)}
            </button>
          {/each}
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
          {#each options as delivery (delivery)}
            <button
              type="button"
              class="hover:bg-accent focus-visible:bg-accent flex w-full items-center justify-between gap-4 rounded-md px-2 py-1.5 text-left text-sm"
              onclick={() => submitOption(delivery)}
              {disabled}
              aria-label={deliveryLabel(delivery)}
              aria-keyshortcuts={delivery === alternate ? 'Control+Enter Meta+Enter' : undefined}
            >
              {deliveryLabel(delivery)}{#if delivery === alternate}<kbd class="text-muted-foreground text-xs" aria-hidden="true">Ctrl/⌘+Enter</kbd>{/if}
            </button>
          {/each}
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
