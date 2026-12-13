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

{#each members as member (member)}
  <span>{@render identity(board, member)}</span>
{/each}

<style>
  span {
    display: inline-flex;
    vertical-align: middle;
    max-width: 100%;
  }

  span + span {
    margin-inline-start: 0.25rem;
  }
</style>
