<script lang="ts">
  import { tick, type Component, type Snippet } from 'svelte';
  import DrawerHeader from './DrawerHeader.svelte';

  let {
    title,
    icon: IconComponent,
    iconClass = '',
    class: className = '',
    width,
    onopen,
    children,
  }: { title: string; icon: Component<{ class: string }>; iconClass?: string; class?: string; width: string; onopen?: () => void; children: Snippet } = $props();

  let expanded = $state(false);
  let trigger = $state<HTMLButtonElement>();
  let drawer = $state<HTMLElement>();

  async function open() {
    expanded = true;
    await tick();
    if (onopen) onopen();
    else drawer?.querySelector('a')?.focus({ preventScroll: true });
  }

  async function minimize() {
    expanded = false;
    await tick();
    trigger?.focus({ preventScroll: true });
  }
</script>

{#if expanded}
  <nav
    bind:this={drawer}
    aria-label={title}
    class="border-border bg-popover text-popover-foreground flex max-h-full min-w-0 flex-col overflow-hidden rounded-2xl border shadow-md {width} {className}"
  >
    <DrawerHeader {title} {minimize} />
    {@render children()}
  </nav>
{:else}
  <button
    bind:this={trigger}
    type="button"
    aria-label={title}
    aria-expanded="false"
    class="text-muted-foreground hover:bg-accent hover:text-foreground flex h-8 shrink-0 cursor-pointer items-center gap-2 rounded-lg px-3 text-sm {className}"
    onclick={open}
  >
    <IconComponent class="size-4 {iconClass}" />{title}
  </button>
{/if}

<style>
  nav :global(button:not(:disabled)) {
    cursor: pointer;
  }
  nav :global(button:focus-visible) {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
</style>
