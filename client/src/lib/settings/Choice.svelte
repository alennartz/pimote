<script lang="ts">
  import { Select } from 'bits-ui';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Check from '@lucide/svelte/icons/check';
  import type { Option, Scalar } from './fields.js';

  let {
    label,
    value,
    options,
    change,
  }: {
    label: string;
    value: Scalar;
    options: Option[];
    change: (value: Scalar) => void;
  } = $props();

  const selected = $derived(options.find((option) => option.value === value));
  const items = $derived(options.map(({ value, label }) => ({ value: String(value), label })));

  function select(key: string) {
    const option = options.find((item) => String(item.value) === key);
    if (option) change(option.value);
  }
</script>

{#snippet swatch(color: string)}
  <span class="border-foreground/20 size-3.5 shrink-0 rounded-full border" style:background={color}></span>
{/snippet}

<Select.Root type="single" value={String(value)} {items} allowDeselect={false} onValueChange={select}>
  <Select.Trigger
    type="button"
    aria-label={label}
    title={String(value)}
    class="bg-background border-input hover:border-muted-foreground/55 focus-visible:ring-ring data-[state=open]:border-ring flex min-h-9 w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg border px-3 text-left text-[0.84rem] transition-colors outline-none focus-visible:ring-2 max-md:min-h-11"
  >
    {#if selected?.swatch}{@render swatch(selected.swatch)}{/if}
    <span class="min-w-0 flex-1 truncate">{selected?.label ?? value}</span>
    <ChevronDown class="text-muted-foreground size-4 shrink-0" />
  </Select.Trigger>
  <Select.Portal>
    <Select.Content
      sideOffset={5}
      align="end"
      class="bg-popover text-popover-foreground ring-foreground/10 z-50 max-h-[min(21rem,var(--bits-select-content-available-height))] w-max max-w-[calc(100vw-1.5rem)] min-w-[max(12rem,var(--bits-select-anchor-width))] overflow-y-auto overscroll-contain rounded-xl p-1 shadow-lg ring-1 outline-none"
    >
      <Select.Viewport>
        {#each options as option (option.value)}
          <Select.Item
            value={String(option.value)}
            label={option.label}
            class="data-highlighted:bg-surface-hover flex min-h-9 cursor-pointer items-center gap-2 rounded-lg px-2.5 text-sm outline-none select-none max-md:min-h-11"
          >
            {#if option.swatch}{@render swatch(option.swatch)}{/if}
            <span class="flex-1">{option.label}</span>
            {#if option.value === value}<Check class="text-primary size-4" />{/if}
          </Select.Item>
        {/each}
      </Select.Viewport>
    </Select.Content>
  </Select.Portal>
</Select.Root>
