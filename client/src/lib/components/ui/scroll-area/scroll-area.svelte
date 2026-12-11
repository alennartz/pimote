<script lang="ts">
  import { ScrollArea as ScrollAreaPrimitive } from 'bits-ui';
  import { Scrollbar } from './index.js';
  import { cn, type WithoutChild } from '#lib/utils.js';

  let {
    ref = $bindable(null),
    viewportRef = $bindable(null),
    class: className,
    orientation = 'vertical',
    type = 'auto',
    viewportProps,
    scrollbarXClasses = '',
    scrollbarYClasses = '',
    children,
    ...restProps
  }: WithoutChild<ScrollAreaPrimitive.RootProps> & {
    orientation?: 'vertical' | 'horizontal' | 'both' | undefined;
    scrollbarXClasses?: string | undefined;
    scrollbarYClasses?: string | undefined;
    viewportRef?: HTMLDivElement | null;
    viewportProps?: Omit<ScrollAreaPrimitive.ViewportProps, 'ref' | 'children'> | undefined;
  } = $props();
</script>

<ScrollAreaPrimitive.Root
  bind:ref
  {type}
  data-slot="scroll-area"
  class={cn('relative min-w-0 overflow-hidden', orientation !== 'vertical' && 'horizontal-scroll-area', className)}
  {...restProps}
>
  <ScrollAreaPrimitive.Viewport
    {...viewportProps}
    bind:ref={viewportRef}
    data-slot="scroll-area-viewport"
    tabindex={viewportProps?.tabindex ?? 0}
    class={cn('cn-scroll-area-viewport focus-visible:ring-ring/50 size-full rounded-[inherit] outline-none focus-visible:ring-2 focus-visible:ring-inset', viewportProps?.class)}
  >
    {@render children?.()}
  </ScrollAreaPrimitive.Viewport>
  {#if orientation === 'vertical' || orientation === 'both'}
    <Scrollbar orientation="vertical" class={scrollbarYClasses} />
  {/if}
  {#if orientation === 'horizontal' || orientation === 'both'}
    <Scrollbar orientation="horizontal" class={scrollbarXClasses} />
  {/if}
  <ScrollAreaPrimitive.Corner />
</ScrollAreaPrimitive.Root>

<style>
  :global(.horizontal-scroll-area > [data-scroll-area-viewport]) {
    margin-block-end: var(--scroll-area-horizontal-track, 10px);
  }
</style>
