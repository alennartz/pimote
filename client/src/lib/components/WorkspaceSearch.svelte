<script lang="ts">
  import Search from '@lucide/svelte/icons/search';
  import X from '@lucide/svelte/icons/x';

  let { search = $bindable(''), results, agents = false, archived = false }: { search?: string; results?: HTMLElement | null; agents?: boolean; archived?: boolean } = $props();
  let input: HTMLInputElement;
  let selected = $state.raw<HTMLElement | null>(null);

  export function focus() {
    input.focus({ preventScroll: true });
  }

  function select(row: HTMLElement | null) {
    selected?.removeAttribute('data-home-selected');
    selected = row;
    if (row) {
      row.setAttribute('data-home-selected', '');
      row.scrollIntoView({ block: 'nearest' });
    }
  }
  $effect(() => {
    void search;
    return () => select(null);
  });
  function clear() {
    select(null);
    search = '';
    focus();
  }
  function keydown(event: KeyboardEvent) {
    if (event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      if (selected) select(null);
      else if (search) clear();
      else input.blur();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      if (selected && results?.contains(selected)) selected.click();
      else select(null);
      return;
    }
    if (!search.trim() || !results || !['ArrowDown', 'ArrowUp'].includes(event.key)) return;
    const rows = Array.from(results.querySelectorAll<HTMLElement>('[data-home-result]:not(:disabled)'));
    if (!rows.length) return;
    event.preventDefault();
    const step = event.key === 'ArrowUp' ? -1 : 1;
    const from = selected ? rows.indexOf(selected) : -1;
    const index = from < 0 ? (step === 1 ? 0 : rows.length - 1) : (from + step + rows.length) % rows.length;
    select(rows[index]);
  }
</script>

<div class="bg-background border-border focus-within:border-ring mx-2 mb-2 flex shrink-0 items-center gap-2 rounded-lg border pl-2.5 max-md:mt-2">
  <Search class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
  <input
    bind:this={input}
    aria-label={agents ? 'Search agents' : archived ? 'Search archived' : 'Search workspaces'}
    placeholder={agents ? 'Search agents and teams…' : archived ? 'Search archived…' : 'Search workspaces…'}
    bind:value={search}
    class="placeholder:text-muted-foreground min-w-0 flex-1 bg-transparent py-2 text-sm outline-none max-md:min-h-11 max-md:text-base"
    enterkeyhint="search"
    spellcheck="false"
    autocapitalize="none"
    onkeydown={keydown}
    onclick={() => select(null)}
  />
  {#if search}
    <button
      type="button"
      class="text-muted-foreground hover:text-foreground grid size-8 shrink-0 cursor-pointer place-items-center max-md:size-11"
      title="Clear search"
      aria-label="Clear search"
      onclick={clear}
    >
      <X class="size-4" />
    </button>
  {:else}
    <kbd class="text-muted-foreground bg-secondary mr-2 hidden rounded px-1.5 text-xs md:block">/</kbd>
  {/if}
  <span class="sr-only" aria-live="polite">{selected?.textContent ?? ''}</span>
</div>
