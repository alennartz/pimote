<script lang="ts">
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import { defaultTranscriptWidth } from '@pimote/shared';
  import { tick } from 'svelte';
  import DesktopQueueList from './DesktopQueueList.svelte';
  import DrawerHeader from './DrawerHeader.svelte';
  import type { Panel, View } from './rotation-view.js';

  let { view, draft }: { view: View; draft: boolean } = $props();
  let host: HTMLDivElement;
  let list: HTMLElement;
  let trigger = $state<HTMLButtonElement>();
  let panel = $state<Panel | null>(null);
  let minimized = $state(false);
  let compact = $state(false);
  let bottomInset = $state(8);
  let open = $state(false);
  let rows: DesktopQueueList;

  function positionQueue() {
    const main = host.closest('main');
    if (!main) return;
    const anchor = draft || minimized ? null : main.querySelector<HTMLElement>('[data-queue-anchor]');
    const measure = () => {
      const bounds = main.getBoundingClientRect();
      const box = anchor?.getBoundingClientRect();
      const beside = box && bounds.width >= 310 + defaultTranscriptWidth.pixels + 16;
      compact = !beside;
      main.style.setProperty('--beside-queue-height', beside ? `${list.offsetHeight}px` : '0px');
      main.style.setProperty('--beside-queue-space', beside ? `${box.left - bounds.left}px` : '0px');
      if (beside) open = false;
      const bottom = beside ? box.top - 16 : host.getBoundingClientRect().top - 6;
      list.style.right = beside ? `calc(${innerWidth - box.left}px + var(--composer-side-gap))` : 'auto';
      list.style.left = beside ? 'auto' : `${bounds.left + 12}px`;
      bottomInset = innerHeight - bottom;
      list.style.maxHeight = `${Math.max(100, bottom - bounds.top - 68)}px`;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    observer.observe(list);
    observer.observe(host);
    if (anchor) {
      observer.observe(anchor);
      const footer = anchor.closest('.conversation-composer');
      if (footer) observer.observe(footer);
    }
    measure();
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      main.style.removeProperty('--beside-queue-height');
      main.style.removeProperty('--beside-queue-space');
      window.removeEventListener('resize', measure);
    };
  }

  $effect(positionQueue);

  function composer() {
    return document.querySelector<HTMLTextAreaElement>('#conversation-composer');
  }

  async function minimize() {
    minimized = true;
    await tick();
    trigger?.focus({ preventScroll: true });
  }

  function focusQueue(last = false) {
    if (compact && !open) {
      if (!draft) minimized = false;
      open = true;
      void tick().then(() => rows?.focus(last));
    } else rows.focus(last);
  }

  function navigate(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || panel) return;
    const { key, target } = event;
    if (key === 'ArrowLeft' && !event.repeat && target instanceof HTMLTextAreaElement && target.selectionEnd === 0 && target === composer()) {
      if (document.querySelector(':is([role="dialog"], [role="alertdialog"], dialog[open]):not([hidden], [data-state="closed"])')) return;
      event.preventDefault();
      const preview = document.querySelector<HTMLAnchorElement>('[data-browser-preview]');
      if (preview) preview.focus({ preventScroll: true });
      else focusQueue();
      return;
    }
    if (target instanceof HTMLAnchorElement && target.hasAttribute('data-browser-preview')) {
      if (key === 'ArrowUp') {
        event.preventDefault();
        focusQueue(true);
      } else if (key === 'ArrowRight') {
        event.preventDefault();
        composer()?.focus({ preventScroll: true });
      }
      return;
    }
    if (!(target instanceof HTMLButtonElement) || !list.contains(target)) return;
    if (key === 'Tab' || key === 'Escape') {
      event.preventDefault();
      open = false;
      (composer() ?? trigger)?.focus({ preventScroll: true });
      return;
    }
  }
</script>

<svelte:window
  onkeydown={navigate}
  onpointerdown={(event) => {
    if (open && !panel && event.target instanceof Node && !host.contains(event.target)) open = false;
  }}
/>

<div bind:this={host} data-desktop-queue={compact ? 'compact' : 'beside'}>
  {#if compact}
    <button
      bind:this={trigger}
      type="button"
      class="text-muted-foreground hover:bg-accent mb-1 flex h-8 items-center gap-2 rounded-lg px-3 text-sm"
      aria-expanded={open}
      onclick={() => {
        if (open) open = false;
        else focusQueue();
      }}
    >
      <ListTodo class="size-4" /> Work queue
    </button>
  {/if}
  <nav
    bind:this={list}
    style:bottom="{bottomInset}px"
    aria-label="Work queue"
    hidden={compact && !open}
    class="border-border bg-popover text-popover-foreground fixed z-20 flex w-[268px] flex-col overflow-hidden rounded-2xl border shadow-md"
  >
    {#if !compact}
      <DrawerHeader title="Work queue" {minimize} />
    {/if}
    <DesktopQueueList bind:this={rows} {view} bind:panel {bottomInset} dismiss={() => (open = false)} />
  </nav>
</div>

<style>
  nav :global(button:not(:disabled)) {
    cursor: pointer;
  }
  nav :global(button:focus-visible) {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
</style>
