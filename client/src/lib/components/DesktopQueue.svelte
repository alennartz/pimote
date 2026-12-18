<script lang="ts">
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import Minus from '@lucide/svelte/icons/minus';
  import { defaultTranscriptWidth } from '@pimote/shared';
  import { tick } from 'svelte';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';
  import { queuePhases, type Panel, type View } from './rotation-view.js';

  let { view, draft }: { view: View; draft: boolean } = $props();
  let host: HTMLDivElement;
  let list: HTMLElement;
  let trigger = $state<HTMLButtonElement>();
  let panel = $state<Panel | null>(null);
  let minimized = $state(false);
  let compact = $state(false);
  let bottomInset = $state(8);
  let open = $state(false);
  const highestAtTop = $derived(view.highestAtTop);

  function positionQueue() {
    const main = host.closest('main');
    if (!main) return;
    const anchor = draft || minimized ? null : main.querySelector<HTMLElement>('[data-queue-anchor]');
    const measure = () => {
      const bounds = main.getBoundingClientRect();
      const box = anchor?.getBoundingClientRect();
      const gap = 32;
      const beside = box && bounds.width >= 310 + defaultTranscriptWidth.pixels + 16;
      compact = !beside;
      if (beside) open = false;
      const bottom = beside ? box.top - 16 : host.getBoundingClientRect().top - 6;
      list.style.right = beside ? `${innerWidth - box.left + gap}px` : 'auto';
      list.style.left = beside ? 'auto' : `${bounds.left + 12}px`;
      bottomInset = innerHeight - bottom;
      list.style.maxHeight = `${Math.max(100, bottom - bounds.top - 68)}px`;
    };
    const observer = new ResizeObserver(measure);
    observer.observe(main);
    observer.observe(host);
    if (anchor) {
      observer.observe(anchor);
      const footer = anchor.closest('.session-composer');
      if (footer) observer.observe(footer);
    }
    measure();
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }

  $effect(positionQueue);

  function composer() {
    return document.querySelector<HTMLTextAreaElement>('#session-composer');
  }

  function queueRows() {
    return Array.from(list.querySelectorAll<HTMLButtonElement>('[data-rotation-row]'));
  }

  function currentRow() {
    const rows = list.querySelectorAll<HTMLButtonElement>('[data-rotation-session]');
    return list.querySelector<HTMLButtonElement>('[data-rotation-row][aria-current]') ?? rows[highestAtTop ? 0 : rows.length - 1];
  }

  async function minimize() {
    minimized = true;
    await tick();
    trigger?.focus({ preventScroll: true });
  }

  function focusQueue(target = currentRow()) {
    if (compact && !open) {
      if (!draft) minimized = false;
      open = true;
      void tick().then(() => target?.focus());
    } else target?.focus();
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
        focusQueue(queueRows().at(-1));
      } else if (key === 'ArrowRight') {
        event.preventDefault();
        composer()?.focus({ preventScroll: true });
      }
      return;
    }
    if (!(target instanceof HTMLButtonElement) || !list.contains(target)) return;
    if (key === 'ArrowRight' && target.dataset.rotationSession) {
      event.preventDefault();
      panel = { kind: 'actions', id: target.dataset.rotationSession, anchor: target };
      return;
    }
    if (key === 'Tab' || key === 'Escape') {
      event.preventDefault();
      open = false;
      (composer() ?? trigger)?.focus({ preventScroll: true });
      return;
    }
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(key)) return;
    const rows = queueRows();
    const row = target.parentElement?.querySelector<HTMLButtonElement>('[data-rotation-row]');
    if (!row) return;
    event.preventDefault();
    const next = (rows.indexOf(row) + (key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length;
    const destination = key === 'Home' ? rows[0] : key === 'End' ? rows.at(-1) : rows[next];
    destination?.focus();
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
      <div class="border-border flex shrink-0 items-center justify-between border-b py-1 pr-1.5 pl-4 text-sm font-medium">
        Work queue
        <button
          type="button"
          title="Minimize work queue"
          aria-label="Minimize work queue"
          class="text-muted-foreground hover:bg-accent hover:text-foreground grid size-7 place-items-center rounded-lg"
          onclick={minimize}
        >
          <Minus class="size-4" />
        </button>
      </div>
    {/if}
    <div class="flex [scrollbar-width:thin] overflow-y-auto overscroll-contain p-1.5 pt-0" class:flex-col={highestAtTop} class:flex-col-reverse={!highestAtTop}>
      <div class="min-w-0 shrink-0">
        <RotationGroups
          {view}
          groups={[...queuePhases, 'working', 'parked']}
          dismiss={() => (open = false)}
          menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })}
        />
      </div>
    </div>
  </nav>
</div>
<RotationPanel {view} bind:panel queueBottomInset={bottomInset} />

<style>
  nav :global(button:not(:disabled)) {
    cursor: pointer;
  }
  nav :global(button:focus-visible) {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
</style>
