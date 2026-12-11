<script lang="ts">
  import { ScrollArea as ScrollAreaPrimitive } from 'bits-ui';
  import { cn, type WithoutChild } from '#lib/utils.js';

  let { ref = $bindable(null), class: className, orientation = 'vertical', children, ...restProps }: WithoutChild<ScrollAreaPrimitive.ScrollbarProps> = $props();
</script>

<ScrollAreaPrimitive.Scrollbar
  bind:ref
  data-slot="scroll-area-scrollbar"
  data-orientation={orientation}
  {orientation}
  class={cn(
    'z-10 flex touch-none overflow-hidden transition-colors select-none data-horizontal:h-[var(--scroll-area-horizontal-track,10px)] data-horizontal:flex-col data-vertical:h-full data-vertical:w-2.5',
    className,
  )}
  {...restProps}
>
  {@render children?.()}
  <ScrollAreaPrimitive.Thumb data-slot="scroll-area-thumb" class="bg-muted-foreground/70 relative flex-1 rounded-full border-2 border-transparent bg-clip-padding" />
</ScrollAreaPrimitive.Scrollbar>
