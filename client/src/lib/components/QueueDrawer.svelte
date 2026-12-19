<script lang="ts">
  import ListTodo from '@lucide/svelte/icons/list-todo';
  import DesktopQueueList from './DesktopQueueList.svelte';
  import HomeDrawer from './HomeDrawer.svelte';
  import { groupColor, type View } from './rotation-view.js';

  let { view }: { view: View } = $props();
  let queue = $state<DesktopQueueList>();
  const iconClass = $derived(view.groups.done.length ? groupColor.done : view.groups.waiting.length ? groupColor.waiting : '');
</script>

{#if view.entries.size}
  <HomeDrawer title="Work queue" icon={ListTodo} {iconClass} width="w-[268px]" onopen={() => queue?.focus()}>
    <DesktopQueueList bind:this={queue} {view} />
  </HomeDrawer>
{/if}
