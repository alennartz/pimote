<script module lang="ts">
  import type Plus from '@lucide/svelte/icons/plus';

  export interface ActionItem {
    label: string;
    detail?: string;
    icon?: typeof Plus;
    disabled?: boolean;
    destructive?: boolean;
    separator?: boolean;
    run: () => void;
  }
</script>

<script lang="ts">
  import type { Snippet } from 'svelte';
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import EllipsisVertical from '@lucide/svelte/icons/ellipsis-vertical';
  import * as Menu from '#lib/components/ui/dropdown-menu/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import type { MenuAnchor } from '#lib/components/rotation-gesture.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { cn } from '#lib/utils.js';

  let {
    label,
    items,
    vertical = false,
    showMobileTrigger = true,
    trigger,
    class: className,
    visible = $bindable(false),
  }: {
    label: string;
    items: ActionItem[];
    vertical?: boolean;
    showMobileTrigger?: boolean;
    trigger?: Snippet;
    class?: string;
    visible?: boolean;
  } = $props();

  let anchor = $state.raw<MenuAnchor | null>(null);
  export function open(at?: MenuAnchor) {
    anchor = at ?? null;
    visible = true;
  }

  $effect(() => {
    if (!visible) anchor = null;
  });
  const style = $derived(
    cn(
      'text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-md focus-visible:ring-2 focus-visible:outline-none data-[state=open]:bg-accent',
      !trigger && 'size-9 max-md:size-11',
      className,
    ),
  );
</script>

{#snippet face()}
  {#if trigger}{@render trigger()}{:else if vertical}<EllipsisVertical class="size-4" />{:else}<Ellipsis class="size-4" />{/if}
{/snippet}

{#snippet choice(item: ActionItem)}
  {#if item.icon}<item.icon class="size-4 shrink-0" />{/if}
  <span class="min-w-0 break-words">
    {item.label}
    {#if item.detail}<span class="text-muted-foreground mt-0.5 block text-xs wrap-anywhere">{item.detail}</span>{/if}
  </span>
{/snippet}

{#if isMobileViewport()}
  <Dialog.Root bind:open={visible}>
    {#if showMobileTrigger}
      <Dialog.Trigger class={style} aria-label={label} title={label}>{@render face()}</Dialog.Trigger>
    {/if}
    <Dialog.Content class="top-auto bottom-0 w-full max-w-full translate-y-0 gap-2 rounded-t-2xl rounded-b-none p-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-full">
      <Dialog.Title class="truncate py-1 pr-10 pl-2">{label}</Dialog.Title>
      <div>
        {#each items as item (item)}
          {#if item.separator}<hr class="my-1" />{/if}
          <button
            type="button"
            class="hover:bg-accent flex min-h-11 w-full items-center gap-3 rounded-lg px-2.5 py-2 text-left text-sm disabled:opacity-50"
            class:text-destructive={item.destructive}
            disabled={item.disabled}
            onclick={() => {
              visible = false;
              item.run();
            }}
          >
            {@render choice(item)}
          </button>
        {/each}
      </div>
    </Dialog.Content>
  </Dialog.Root>
{:else}
  <Menu.Root bind:open={visible}>
    <Menu.Trigger class={style} aria-label={label} title={label}>{@render face()}</Menu.Trigger>
    <Menu.Content align={anchor ? 'start' : 'end'} customAnchor={anchor} collisionPadding={8} class="w-64 max-w-[calc(100vw-1rem)]">
      <Menu.Group>
        <Menu.GroupHeading class="text-muted-foreground truncate py-2">{label}</Menu.GroupHeading>
        <Menu.Separator />
        {#each items as item (item)}
          {#if item.separator}<Menu.Separator />{/if}
          <Menu.Item class="min-h-9 cursor-pointer gap-2.5 px-2.5" disabled={item.disabled} variant={item.destructive ? 'destructive' : 'default'} onSelect={item.run}>
            {@render choice(item)}
          </Menu.Item>
        {/each}
      </Menu.Group>
    </Menu.Content>
  </Menu.Root>
{/if}
