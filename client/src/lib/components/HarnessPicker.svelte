<script lang="ts">
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import type { SessionHarness } from '#lib/session-harness.js';

  let { harness = $bindable(), disabled = false, compact = false }: { harness?: SessionHarness; disabled?: boolean; compact?: boolean } = $props();
</script>

{#if serverCapabilities.harnesses.length > 1}
  <label class={compact ? 'text-muted-foreground flex shrink-0 items-center justify-between gap-2 border-t px-3 py-1 text-xs' : 'flex flex-col gap-1.5 text-sm font-medium'}>
    <span class="shrink-0">{compact ? 'Harness for new sessions' : 'Harness'}</span>
    <select
      {disabled}
      bind:value={() => harness?.id ?? serverCapabilities.defaultHarness?.id, (id) => (harness = serverCapabilities.harnesses.find((choice) => choice.id === id))}
      class="focus-visible:ring-ring min-w-0 truncate rounded-md focus-visible:ring-2 {compact
        ? 'text-foreground hover:bg-accent min-h-8 max-w-[50%] bg-transparent px-2 text-sm font-medium max-md:min-h-10'
        : 'border-input bg-background min-h-10 border px-3'}"
    >
      {#each serverCapabilities.harnesses as choice (choice.id)}
        <option value={choice.id}>{choice.label}</option>
      {/each}
    </select>
  </label>
{/if}
