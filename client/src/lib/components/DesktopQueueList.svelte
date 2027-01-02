<script lang="ts">
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import RotationGroups from './RotationGroups.svelte';
  import RotationPanel from './RotationPanel.svelte';
  import { queuePhases, type Panel, type View } from './rotation-view.js';

  let { view, panel = $bindable(null), bottomInset, dismiss }: { view: View; panel?: Panel | null; bottomInset?: number; dismiss?: () => void } = $props();

  let list: HTMLDivElement;
  const highestAtTop = $derived(view.highestAtTop);

  function queueRows() {
    return Array.from(list.querySelectorAll<HTMLButtonElement>('[data-rotation-row]'));
  }

  function currentRow() {
    const rows = list.querySelectorAll<HTMLButtonElement>('[data-rotation-conversation], [data-work-item]');
    return list.querySelector<HTMLButtonElement>('[data-rotation-row][aria-current]') ?? rows[highestAtTop ? 0 : rows.length - 1];
  }

  export function focus(last = false) {
    const target = last ? queueRows().at(-1) : currentRow();
    (target ?? list.querySelector('button'))?.focus();
  }

  function navigate(event: KeyboardEvent) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || panel) return;
    const { key, target } = event;
    if (!(target instanceof HTMLButtonElement)) return;
    if (key === 'ArrowRight' && target.dataset.rotationConversation) {
      event.preventDefault();
      panel = { kind: 'actions', id: target.dataset.rotationConversation, anchor: target };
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

<div
  bind:this={list}
  onkeydowncapture={navigate}
  class="flex [scrollbar-width:thin] overflow-y-auto overscroll-contain p-1.5 pt-0"
  class:flex-col={highestAtTop}
  class:flex-col-reverse={!highestAtTop}
>
  <div class="min-w-0 shrink-0">
    <button
      type="button"
      class="text-muted-foreground hover:bg-accent mt-1 w-full rounded-lg px-2.5 py-2 text-left text-sm"
      onclick={() => {
        dismiss?.();
        rotation.openWork();
      }}
    >
      Backlog
    </button>
    <RotationGroups {view} groups={[...queuePhases, 'active', 'parked']} {dismiss} menu={(entry, anchor) => (panel = { kind: 'actions', id: entry.id, anchor })} />
  </div>
</div>
<RotationPanel {view} bind:panel queueBottomInset={bottomInset} />
