<script lang="ts">
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import { DropdownMenuTrigger } from '#lib/components/ui/dropdown-menu/index.js';

  let {
    variant,
    label,
    value,
    title,
    disabled,
    error,
  }: {
    variant: 'inline' | 'pane';
    label: 'Model' | 'Thinking';
    value: string;
    title: string;
    disabled: boolean;
    error?: string;
  } = $props();
</script>

<div class="relative min-w-0" class:shrink-0={label === 'Thinking'}>
  {#if variant === 'pane'}
    <DropdownMenuTrigger
      class="group focus-visible:ring-ring w-full min-w-0 cursor-pointer space-y-1 rounded-md text-left outline-none focus-visible:ring-2 disabled:opacity-50"
      {disabled}
      {title}
    >
      <span class="text-muted-foreground block text-xs">{label}</span>
      <span class="bg-secondary group-hover:bg-accent border-border flex min-h-11 items-center justify-between gap-1 rounded-lg border px-2 text-[13px] md:min-h-9">
        <span class="truncate">{value}</span>
        <ChevronDown class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </span>
    </DropdownMenuTrigger>
  {:else}
    <DropdownMenuTrigger
      class="text-muted-foreground hover:text-foreground hover:bg-accent flex h-8 w-full max-w-56 min-w-0 items-center gap-1 rounded-md px-2 text-xs disabled:opacity-50"
      {disabled}
      {title}
    >
      <span class="truncate">{value}</span>
      <ChevronDown class="size-3.5 shrink-0" aria-hidden="true" />
    </DropdownMenuTrigger>
  {/if}
  {#if error}
    <p
      role="alert"
      class="text-destructive text-xs wrap-anywhere {variant === 'inline'
        ? 'bg-popover border-border absolute bottom-full left-0 z-10 mb-1 w-max max-w-64 rounded-md border px-2 py-1 shadow-md'
        : 'mt-1'}"
    >
      {error}
    </p>
  {/if}
</div>
