<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import type { FindMatch } from '#lib/conversation-find.js';

  interface Props {
    matches: readonly FindMatch[];
    onMatch: (match: FindMatch) => void;
    onClose: () => void;
    query?: string;
    loading?: boolean;
    failed?: boolean;
    onEarlier?: () => void;
    active?: FindMatch | null;
  }

  let { matches, onMatch, onClose, query = $bindable(''), loading, failed, onEarlier, active }: Props = $props();
  let currentIndex = $derived(matches.findIndex((match) => match.messageKey === active?.messageKey && match.blockIndex === active.blockIndex && match.offset === active.offset));

  function move(direction: 1 | -1): void {
    if (matches.length === 0) return;
    const start = currentIndex === -1 && direction === -1 ? 0 : currentIndex;
    currentIndex = (start + direction + matches.length) % matches.length;
    onMatch(matches[currentIndex]);
  }

  export function focusInput(): void {
    if (isMobileViewport()) return;
    inputElement?.focus();
    inputElement?.select();
  }

  let inputElement: HTMLInputElement | undefined = $state();
</script>

<div class="findbar" role="search">
  <input bind:this={inputElement} bind:value={query} placeholder="Find in conversation" aria-label="Find in conversation" />
  <span class="count" aria-live="polite">
    {#if loading}
      Searching…
    {:else if matches.length}
      {matches.length}{onEarlier ? '+' : ''} {matches.length === 1 && !onEarlier ? 'match' : 'matches'}
    {:else if query.trim() && !failed && !onEarlier}
      No matches
    {/if}
  </span>
  {#if onEarlier}
    <button class="earlier" type="button" disabled={loading} onclick={onEarlier}>Find earlier</button>
  {/if}
  <button type="button" aria-label="Previous match" onclick={() => move(-1)} disabled={matches.length === 0}>↑</button>
  <button type="button" aria-label="Next match" onclick={() => move(1)} disabled={matches.length === 0}>↓</button>
  <button type="button" aria-label="Close find" onclick={onClose}>✕</button>
</div>

<style>
  .findbar {
    display: flex;
    align-items: center;
    gap: 0.35rem;
    width: min(100% - 1rem, 560px);
    margin: 0 auto 0.5rem;
    padding: 0.35rem 0.45rem;
    border: 1px solid var(--border);
    border-radius: 0.45rem;
    background: var(--background);
    box-shadow: 0 2px 8px var(--shadow-color);
  }

  input {
    min-width: 0;
    flex: 1;
    border: 0;
    outline: 0;
    background: transparent;
    color: var(--foreground);
    font: inherit;
    font-size: 0.85rem;
  }

  .count {
    color: var(--muted-foreground);
    font-size: 0.75rem;
    white-space: nowrap;
  }

  button {
    display: inline-flex;
    width: 1.7rem;
    height: 1.7rem;
    align-items: center;
    justify-content: center;
    border: 0;
    border-radius: 0.3rem;
    background: transparent;
    color: var(--foreground);
    cursor: pointer;
  }

  .earlier {
    width: auto;
    white-space: nowrap;
    font-size: 0.8rem;
  }

  button:hover:not(:disabled),
  button:focus-visible {
    background: var(--secondary);
  }

  button:disabled {
    cursor: default;
    opacity: 0.45;
  }
</style>
