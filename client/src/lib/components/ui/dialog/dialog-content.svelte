<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { Dialog as DialogPrimitive } from 'bits-ui';
  import DialogPortal from './dialog-portal.svelte';
  import type { Snippet } from 'svelte';
  import * as Dialog from './index.js';
  import { cn, type WithoutChildrenOrChild } from '#lib/utils.js';
  import type { ComponentProps } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import XIcon from '@lucide/svelte/icons/x';

  let {
    ref = $bindable(null),
    class: className,
    portalProps,
    overlayClass,
    children,
    showCloseButton = true,
    overlay = true,
    onOpenAutoFocus,
    onCloseAutoFocus,
    ...restProps
  }: WithoutChildrenOrChild<DialogPrimitive.ContentProps> & {
    portalProps?: WithoutChildrenOrChild<ComponentProps<typeof DialogPortal>>;
    overlayClass?: string;
    children: Snippet;
    showCloseButton?: boolean;
    overlay?: boolean;
  } = $props();

  let openedFromEditor = false;

  function focusDialog(event: Event) {
    openedFromEditor = !!document.activeElement?.matches('input, textarea, [contenteditable="true"]');
    onOpenAutoFocus?.(event);
    if (event.defaultPrevented || !isMobileViewport()) return;
    event.preventDefault();
    ref?.focus({ preventScroll: true });
  }
</script>

<DialogPortal {...portalProps}>
  {#if overlay}
    <Dialog.Overlay class={overlayClass} />
  {/if}
  <DialogPrimitive.Content
    bind:ref
    onOpenAutoFocus={focusDialog}
    onCloseAutoFocus={(event) => {
      onCloseAutoFocus?.(event);
      if (openedFromEditor && isMobileViewport()) event.preventDefault();
    }}
    data-slot="dialog-content"
    class={cn(
      'bg-background data-open:animate-in data-closed:animate-out data-closed:fade-out-0 data-open:fade-in-0 data-closed:zoom-out-95 data-open:zoom-in-95 ring-foreground/10 fixed top-1/2 left-1/2 z-50 grid max-h-[calc(100dvh-2rem)] w-full max-w-[calc(100%-2rem)] -translate-x-1/2 -translate-y-1/2 grid-cols-[minmax(0,1fr)] gap-4 overflow-y-auto overscroll-contain rounded-xl p-4 text-sm ring-1 duration-100 outline-none sm:max-w-sm',
      className,
    )}
    {...restProps}
  >
    {@render children?.()}
    {#if showCloseButton}
      <DialogPrimitive.Close data-slot="dialog-close">
        {#snippet child({ props })}
          <Button variant="ghost" class="absolute top-1.5 right-1.5 max-md:size-11" size="icon-sm" {...props}>
            <XIcon />
            <span class="sr-only">Close</span>
          </Button>
        {/snippet}
      </DialogPrimitive.Close>
    {/if}
  </DialogPrimitive.Content>
</DialogPortal>
