<script lang="ts">
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { untrack } from 'svelte';
  import type { WorkspaceInfo } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import WorkspaceNatureIcon, { workspaceIconKind } from './WorkspaceNatureIcon.svelte';
  import WorkspaceCreatorWizard from './WorkspaceCreatorWizard.svelte';

  /** Controlled open state — the homepage toolbar owns the trigger. */
  let { open = $bindable(false) }: { open?: boolean } = $props();

  let query = $state('');
  /** The wizard took over the dialog body — the picker hides until the dialog reopens. */
  let wizardActive = $state(false);

  function reset(): void {
    query = '';
    wizardActive = false;
  }

  // Every close path funnels through handleOpenChange and resets; this effect
  // covers a programmatic open so the picker always starts fresh regardless.
  let wasOpen = false;
  $effect(() => {
    if (open && !wasOpen) reset();
    wasOpen = open;
  });

  function handleOpenChange(value: boolean): void {
    open = value;
    if (!value) reset();
  }

  // Picker over discovered workspaces — independent of the homepage search so
  // opening it never disturbs the list behind it. A query is server-side over
  // the full set (scanned and source-listed, on disk or not), so every workspace
  // the server knows is pickable regardless of the fetched window.
  let results = $state<WorkspaceInfo[]>([]);
  let searching = $state(false);
  let searchToken = 0;

  const active = $derived(query.trim() !== '');
  const pickerWorkspaces = $derived(active ? results : [...workspaceStore.workspaces].sort((a, b) => a.name.localeCompare(b.name) || a.path.localeCompare(b.path)));

  /** A query replaces the shown set with the server matches. */
  async function runSearch(): Promise<void> {
    const token = ++searchToken;
    if (!active) {
      results = [];
      searching = false;
      return;
    }
    searching = true;
    const found = await workspaceStore.searchCandidates(query);
    if (token !== searchToken) return;
    results = found;
    searching = false;
  }

  $effect(() => {
    query;
    untrack(() => void runSearch());
  });

  /** Personas lead with the persona's display name; repositories keep the basename. */
  function pickerLabel(workspace: { name: string; persona?: { name?: string } }): string {
    return workspace.persona?.name ?? workspace.name;
  }

  async function newSession(workspacePath: string): Promise<void> {
    handleOpenChange(false);
    const response = await openNewSession(workspacePath);
    if (!response.success && !isSessionOpenCancelledResponse(response)) console.error('Failed to create new session:', response.error);
  }
</script>

<Dialog.Root {open} onOpenChange={handleOpenChange}>
  <Dialog.Content class="sm:max-w-lg">
    <Dialog.Header>
      <Dialog.Title>Start a new session</Dialog.Title>
      <Dialog.Description>
        {#if wizardActive}
          Create a workspace to start a session in it.
        {:else}
          Pick a workspace{workspaceStore.roots.length ? ' or create one' : ''}. Search includes workspaces not on disk yet.
        {/if}
      </Dialog.Description>
    </Dialog.Header>

    <div class="flex flex-col gap-4">
      <WorkspaceCreatorWizard onDone={() => handleOpenChange(false)} onActiveChange={(active) => (wizardActive = active)} />

      {#if !wizardActive}
        <Input bind:value={query} placeholder="Search workspaces" autofocus />

        <div class="border-border max-h-80 overflow-y-auto rounded-md border">
          {#if searching}
            <div class="text-muted-foreground px-3 py-6 text-center text-sm">Searching…</div>
          {:else if pickerWorkspaces.length === 0}
            <div class="text-muted-foreground px-3 py-6 text-center text-sm">No matching workspaces.</div>
          {:else}
            <div class="flex flex-col p-1">
              {#each pickerWorkspaces as workspace (workspace.path)}
                <button
                  class="hover:bg-accent hover:text-accent-foreground flex items-start gap-2 rounded-md px-3 py-2 text-left transition-colors"
                  disabled={connection.status !== 'connected'}
                  onclick={() => void newSession(workspace.path)}
                >
                  <WorkspaceNatureIcon kind={workspaceIconKind(workspace)} class="text-muted-foreground mt-0.5 size-4 shrink-0" />
                  <div class="min-w-0 flex-1">
                    <div class="truncate text-sm font-medium">{pickerLabel(workspace)}</div>
                    <div class="text-muted-foreground truncate text-xs">{workspace.path}</div>
                  </div>
                </button>
              {/each}
            </div>
          {/if}
        </div>
      {/if}

      <Dialog.Footer class="flex gap-2">
        <div class="flex-1"></div>
        <Button variant="outline" type="button" onclick={() => handleOpenChange(false)}>Cancel</Button>
      </Dialog.Footer>
    </div>
  </Dialog.Content>
</Dialog.Root>
