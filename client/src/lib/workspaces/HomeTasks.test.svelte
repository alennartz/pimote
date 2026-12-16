<script lang="ts">
  import type { ComponentProps } from 'svelte';
  import WorkspaceList from '#lib/components/WorkspaceList.svelte';
  import HomeTasks from './HomeTasks.svelte';

  let {
    search = '',
    scrollElement,
    ...props
  }: Partial<Pick<ComponentProps<typeof HomeTasks>, 'target' | 'search' | 'onHandled' | 'onSearchState'>> & { scrollElement?: HTMLDivElement } = $props();
  let expandedIds = $state.raw<string[]>([]);
</script>

<HomeTasks {search} {expandedIds} {...props}>
  {#snippet children(tasks)}
    <WorkspaceList {search} {tasks} {scrollElement} bind:expandedIds target={props.target} onHandled={props.onHandled} />
  {/snippet}
</HomeTasks>
