<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    board,
    members,
    identity,
  }: {
    board: 'local' | 'downstream';
    members: readonly string[];
    identity: Snippet<['local' | 'downstream', string]>;
  } = $props();
</script>

{#each members as member, index (member)}
  {index > 0 ? ' ' : ''}{@render identity(board, member)}
{/each}
