<script lang="ts">
  import { onMount } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import GitFork from '@lucide/svelte/icons/git-fork';
  import Layers from '@lucide/svelte/icons/layers';
  import List from '@lucide/svelte/icons/list';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Settings from '@lucide/svelte/icons/settings';
  import Trash from '@lucide/svelte/icons/trash-2';
  import { showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import { launchWorkspace } from './rotation-launcher.js';
  import type { WorkspaceHit } from './results.js';

  let {
    hit,
    onBack,
    onStart,
    onCleanup,
    perform,
  }: {
    hit: WorkspaceHit;
    onBack: () => void;
    onStart: (path: string) => void;
    onCleanup: (primary: string, id: string) => void;
    perform: (run: () => void | Promise<void>) => void;
  } = $props();

  let list: HTMLDivElement;
  function choices() {
    return [...list.querySelectorAll('button')];
  }
  onMount(() => choices()[0]?.focus());

  function navigate(event: KeyboardEvent) {
    if (event.isComposing || event.defaultPrevented) return;
    const buttons = choices();
    const index = buttons.findIndex((button) => button === event.target);
    if (event.key === 'ArrowLeft') onBack();
    else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      buttons[(index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length]?.focus();
    } else if (event.key === 'Enter') buttons[index]?.click();
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
</script>

{#snippet choice(label: string, icon: typeof Check, run: () => void, detail?: string)}
  {@const Icon = icon}
  <button
    type="button"
    class="hover:bg-accent focus:bg-accent focus:text-accent-foreground flex min-h-9 w-full items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left outline-none max-md:min-h-11"
    onclick={run}
    onkeydown={navigate}
  >
    <Icon class="text-muted-foreground size-4 shrink-0" />
    <span>
      {label}{#if detail}<span class="text-muted-foreground block text-xs">{detail}</span>{/if}
    </span>
  </button>
{/snippet}

<div class="min-h-0 overflow-y-auto p-3">
  <p class="text-muted-foreground mx-2 mb-3 truncate text-xs">
    {hit.kind === 'task' ? `${hit.task.primary} · Task workspace` : hit.kind === 'manager' ? hit.manager.managerRoot : `${hit.workspace.path} · Primary workspace`}
  </p>
  <div bind:this={list}>
    {#if hit.kind === 'task'}
      {@const { id, primary, ready } = hit.task}
      {@render choice('Stack task…', GitFork, () => launchWorkspace({ view: 'create', primary, stack: id }), 'Start from this task’s commits')}
      {#if ready}
        {@render choice('Cleanup…', Trash, () => onCleanup(primary, id), 'Archive this task and remove dedicated worktrees')}
      {/if}
      {@render choice(ready ? 'Undo ready' : 'Mark ready for cleanup', Check, () =>
        perform(async () => {
          await taskWorkspace({ op: ready ? 'reopen' : 'ready', id });
        }),
      )}
      {@render choice('New session', MessageSquare, () => onStart(hit.task.path), 'Use this task’s checkout')}
      {@render choice('Show in Workspaces', List, () => perform(() => showWorkspaces({ kind: 'task', primary, id })), 'View sessions and details')}
    {:else if hit.kind === 'manager'}
      {@render choice('Open conversation', MessageSquare, () => onStart(hit.manager.managerRoot), hit.manager.label)}
      {@render choice('Show Manager sessions', List, () => perform(() => showWorkspaces({ kind: 'search', query: hit.manager.label })))}
    {:else}
      {@const { path, taskCount } = hit.workspace}
      {#if taskCount !== undefined && !hit.workspace.archived}
        {@render choice('New task…', Layers, () => launchWorkspace({ view: 'create', primary: path }), 'Start in an isolated checkout')}
      {/if}
      {#if hit.workspace.persona?.durable}
        {@render choice('Open conversation', MessageSquare, () => onStart(path))}
      {:else}
        {@render choice('New session', MessageSquare, () => onStart(path), 'Use the original files')}
      {/if}
      {@render choice('Show in Workspaces', List, () => perform(() => showWorkspaces({ kind: 'primary', path })), 'View sessions and details')}
      {@render choice('Manage workspace…', Settings, () => perform(() => showWorkspaces({ kind: 'primary', path, action: 'manage' })))}
    {/if}
  </div>
  <p class="text-muted-foreground mx-2 mt-3 text-xs max-md:hidden">← Back · ↑ ↓ Choose · Enter Run</p>
</div>
