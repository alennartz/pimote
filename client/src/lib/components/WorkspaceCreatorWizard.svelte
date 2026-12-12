<script module lang="ts">
  import type { WorkspaceInfo, HubMemberRepresentation, ListWorkspaceParentsResponseData, PimoteCommand } from '@pimote/shared';

  import { workspaceKindLabels, type WorkspaceIconKind } from './WorkspaceNatureIcon.svelte';

  export type WizardKind = WorkspaceIconKind;

  const KIND_ROW = Object.keys(workspaceKindLabels) as WizardKind[];

  export function isHubKind(kind: WizardKind): boolean {
    return kind === 'hub' || kind === 'team';
  }

  export function isPersonaKind(kind: WizardKind): boolean {
    return kind === 'persona' || kind === 'team';
  }

  function displayName(workspace: WorkspaceInfo): string {
    return workspace.persona?.name ?? workspace.name;
  }

  /** Workspace-name rule of the old NewSessionDialog: trimmed, nonempty, no path separators, no dot names. */
  export function validateWorkspaceName(name: string): string | null {
    if (!name.trim()) return 'Name is required';
    if (name.includes('/') || name.includes('\\')) return 'Name cannot contain path separators';
    if (name === '.' || name === '..') return 'Invalid name';
    return null;
  }

  /** The one creation command per kind, with the trimmed text step body. Persona
   *  kinds always carry `description` and `personaText`, possibly empty. Hub
   *  kinds carry the Members-phase layout choice; omission means symlinks. */
  export function creationCommand(input: {
    kind: WizardKind;
    root: string;
    name: string;
    description: string;
    text: string;
    memberPaths: string[];
    memberRepresentation?: HubMemberRepresentation;
  }): PimoteCommand {
    const { kind, root, name, description, text, memberPaths, memberRepresentation } = input;
    const body = text.trim();
    if (kind === 'persona') {
      return { type: 'create_persona_workspace', root, name, description: description.trim(), personaText: body };
    }
    if (kind === 'hub') {
      return { type: 'create_hub', root, name, memberPaths, body, ...(memberRepresentation === 'worktree' ? { memberRepresentation } : {}) };
    }
    if (kind === 'team') {
      return {
        type: 'create_hub',
        root,
        name,
        memberPaths,
        description: description.trim(),
        personaText: body,
        ...(memberRepresentation === 'worktree' ? { memberRepresentation } : {}),
      };
    }
    return { type: 'create_workspace', root, name, body };
  }
</script>

<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { openNewSession } from '#lib/stores/session-registry.svelte.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import WorkspaceNatureIcon from './WorkspaceNatureIcon.svelte';
  import MemberPicker from './MemberPicker.svelte';

  /**
   * Four-kind workspace creation wizard (plan: 0.15-2 dashboard workspace UX):
   * kind icon row plus composable steps — identity (name, parent) always, a
   * member picker for the hub variants, and a skippable text step titled
   * "Vision" (repositories and hubs) or "Persona" (personas and teams). Every flow ends in
   * `open_session` in the new workspace. Creation and session-opening failures
   * display the server error; a failed creation never opens a session.
   */
  let { onDone, onActiveChange }: { onDone?: () => void; onActiveChange?: (active: boolean) => void } = $props();

  type WizardStep = 'identity' | 'members' | 'text';

  const textId = $props.id();
  let kind: WizardKind | null = $state(null);
  let step: WizardStep = $state('identity');
  let name = $state('');
  let description = $state('');
  let text = $state('');
  let selectedPaths: string[] = $state([]);
  /** Code-member layout for hub kinds; personas always symlink. */
  let memberRepresentation = $state<HubMemberRepresentation>('symlink');
  /** Natures of search results by path — search-only rows are not yet in
   *  the shared workspace list, and the worktree count must include them. */
  const searchedNatures = new SvelteMap<string, WorkspaceInfo['nature']>();
  let parents = $state<string[]>([]);
  let selectedParent = $state('');
  let loadingParents = $state(false);
  let parentError = $state('');
  let error = $state('');
  let creating = $state(false);
  /** The created workspace's path: kept across a failed `open_session`, so a
   *  retry only re-opens the session (re-sending creation would answer
   *  `Directory already exists`). */
  let createdWorkspacePath = $state('');

  async function loadParents(): Promise<void> {
    if (loadingParents) return;
    loadingParents = true;
    parentError = '';
    try {
      const response = await connection.send({ type: 'list_workspace_parents' });
      if (!response.success) throw new Error(response.error ?? 'Could not load workspace locations');
      parents = (response.data as ListWorkspaceParentsResponseData).paths;
      selectedParent = parents[0] ?? '';
      if (!selectedParent) parentError = 'No scanned directories are available for creation.';
    } catch (e) {
      parentError = e instanceof Error ? e.message : 'Could not load workspace locations';
    } finally {
      loadingParents = false;
    }
  }

  const byDisplayName = (a: WorkspaceInfo, b: WorkspaceInfo) => displayName(a).localeCompare(displayName(b)) || a.path.localeCompare(b.path);
  /** Any workspace the server lists is a valid member, on disk or not. */
  const memberCandidates = $derived([...workspaceStore.workspaces].sort(byDisplayName));
  /** Server search results through the same ordering as the rows. */
  const searchMembers = (query: string) =>
    workspaceStore.searchCandidates(query).then((rows) => {
      const sorted = rows.sort(byDisplayName);
      for (const workspace of sorted) searchedNatures.set(workspace.path, workspace.nature);
      return sorted;
    });

  /** Selecting a kind resets the flow to its identity step. */
  function selectKind(next: WizardKind): void {
    kind = next;
    step = 'identity';
    name = '';
    description = '';
    text = '';
    selectedPaths = [];
    memberRepresentation = 'symlink';
    searchedNatures.clear();
    if (!parents.length) void loadParents();
    createdWorkspacePath = '';
    error = '';
    onActiveChange?.(true);
  }

  function toggleMember(path: string): void {
    selectedPaths = selectedPaths.includes(path) ? selectedPaths.filter((p) => p !== path) : [...selectedPaths, path];
  }

  /** Selected code members — the worktree count, search results included. */
  const selectedCodeCount = $derived(
    selectedPaths.filter((path) => {
      const workspace = workspaceStore.workspaces.find((candidate) => candidate.path === path);
      return (workspace?.nature ?? searchedNatures.get(path)) === 'code';
    }).length,
  );
  const representationNote = $derived(
    memberRepresentation === 'worktree'
      ? `${selectedCodeCount} code member${selectedCodeCount === 1 ? '' : 's'} will use nested detached worktrees. Persona members remain symlinked.`
      : 'Code members stay at their canonical workspaces. Persona members always use symlinks.',
  );

  /** Validation lives in the click handlers, never in a DOM `disabled` gate on input-derived state. */
  function advanceStep(): void {
    if (kind === null) return;
    if (step === 'identity') {
      if (!selectedParent) return;
      const failure = validateWorkspaceName(name.trim());
      if (failure) {
        error = failure;
        return;
      }
      step = isHubKind(kind) ? 'members' : 'text';
      error = '';
      return;
    }
    if (step === 'members') {
      if (selectedPaths.length === 0) {
        error = 'Select at least one member';
        return;
      }
      step = 'text';
      error = '';
    }
  }

  function stepBack(): void {
    if (step === 'text') step = kind !== null && isHubKind(kind) ? 'members' : 'identity';
    else if (step === 'members') step = 'identity';
    error = '';
  }

  /** Create the workspace, then open a session in it. Failures surface in the wizard. */
  async function createAndOpen(): Promise<void> {
    if (kind === null || creating) return;
    if (createdWorkspacePath === '') {
      const failure = validateWorkspaceName(name.trim());
      if (failure) {
        error = failure;
        return;
      }
    }
    creating = true;
    error = '';
    try {
      let workspacePath = createdWorkspacePath;
      if (workspacePath === '') {
        const response = await connection.send(
          creationCommand({ kind, root: selectedParent, name: name.trim(), description, text, memberPaths: selectedPaths, memberRepresentation }),
        );
        if (!response.success) {
          error = response.error ?? 'Failed to create workspace';
          return;
        }
        workspacePath = (response.data as { workspacePath: string }).workspacePath;
        createdWorkspacePath = workspacePath;
      }
      const openResponse = await openNewSession(workspacePath);
      if (!openResponse.success) {
        if (!isSessionOpenCancelledResponse(openResponse)) error = openResponse.error ?? 'Failed to open session';
        return;
      }
      creating = false;
      onDone?.();
      return;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Failed to create workspace';
    } finally {
      creating = false;
    }
  }
</script>

{#if workspaceStore.roots.length > 0}
  <div class="flex flex-col gap-4">
    <!-- Kind icon row: visible on every step, selected kind highlighted. -->
    <div class="flex flex-wrap gap-2">
      {#each KIND_ROW as entry (entry)}
        <button
          type="button"
          class="border-border hover:bg-accent hover:text-accent-foreground flex flex-col items-center gap-1 rounded-md border px-3 py-2 transition-colors {kind === entry
            ? 'bg-accent text-accent-foreground'
            : ''}"
          aria-label="New {entry}"
          title="New {entry}"
          onclick={() => selectKind(entry)}
        >
          <WorkspaceNatureIcon kind={entry} class="size-5 shrink-0" />
          <span class="text-xs">{workspaceKindLabels[entry]}</span>
        </button>
      {/each}
    </div>

    {#if kind !== null}
      {#if step === 'identity'}
        <div class="flex flex-col gap-1.5">
          <Input bind:value={name} placeholder="Workspace name" autocapitalize="none" />
          {#if isPersonaKind(kind)}
            <Input bind:value={description} placeholder="Description (optional)" />
          {/if}
          {#if loadingParents}
            <div class="text-muted-foreground text-sm" role="status">Loading locations…</div>
          {:else if parentError}
            <div class="flex items-center justify-between gap-2">
              <span class="text-destructive text-sm" role="alert">{parentError}</span>
              <Button variant="outline" size="sm" onclick={() => void loadParents()}>Retry</Button>
            </div>
          {:else if parents.length === 1}
            <div class="text-muted-foreground text-sm wrap-anywhere">Create in {selectedParent}</div>
          {:else}
            <label class="flex min-w-0 flex-col gap-1 text-sm">
              Create in
              <select
                class="border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-9 w-full min-w-0 rounded-lg border px-2.5 text-base outline-none focus-visible:ring-3 md:text-sm"
                bind:value={selectedParent}
              >
                {#each parents as path (path)}
                  <option value={path}>{path}</option>
                {/each}
              </select>
            </label>
          {/if}
        </div>
      {:else if step === 'members'}
        <MemberPicker candidates={memberCandidates} {selectedPaths} onToggle={toggleMember} search={searchMembers} />
        {#if isHubKind(kind)}
          <div class="flex flex-col gap-1.5">
            <div class="text-muted-foreground text-xs font-medium">Code member layout</div>
            <div class="flex gap-2">
              <button
                type="button"
                class="border-border hover:bg-accent hover:text-accent-foreground rounded-md border px-2.5 py-1 text-sm transition-colors {memberRepresentation === 'symlink'
                  ? 'bg-accent text-accent-foreground'
                  : ''}"
                aria-pressed={memberRepresentation === 'symlink'}
                onclick={() => (memberRepresentation = 'symlink')}
              >
                Symlinks
              </button>
              <button
                type="button"
                class="border-border hover:bg-accent hover:text-accent-foreground rounded-md border px-2.5 py-1 text-sm transition-colors {memberRepresentation === 'worktree'
                  ? 'bg-accent text-accent-foreground'
                  : ''}"
                aria-pressed={memberRepresentation === 'worktree'}
                onclick={() => (memberRepresentation = 'worktree')}
              >
                Detached worktrees
              </button>
            </div>
            <p class="text-muted-foreground text-xs">{representationNote}</p>
          </div>
        {/if}
      {:else}
        <div class="flex flex-col gap-1.5">
          <div class="text-sm wrap-anywhere">{selectedParent.replace(/\/$/, '')}/{name.trim()}</div>
          <label for={textId} class="text-muted-foreground text-xs font-medium">{isPersonaKind(kind) ? 'Persona' : 'Vision'}</label>
          <textarea
            id={textId}
            bind:value={text}
            class="border-input focus-visible:border-ring focus-visible:ring-ring/50 min-h-24 w-full rounded-lg border bg-transparent px-2.5 py-1 text-base outline-none focus-visible:ring-3 md:text-sm"
          ></textarea>
        </div>
      {/if}

      {#if error}
        <p class="text-destructive text-sm">{error}</p>
      {/if}

      <div class="flex gap-2">
        {#if step !== 'identity'}
          <Button variant="outline" onclick={stepBack} disabled={creating}>Back</Button>
        {/if}
        <div class="flex-1"></div>
        {#if step === 'text'}
          <Button onclick={() => void createAndOpen()} disabled={creating}>Create</Button>
        {:else}
          <Button onclick={advanceStep} disabled={creating || !selectedParent}>Next</Button>
        {/if}
      </div>
    {/if}
  </div>
{/if}
