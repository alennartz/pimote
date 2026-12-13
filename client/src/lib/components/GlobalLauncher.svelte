<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { createHotkey, formatForDisplay, type RegisterableHotkey } from '@tanstack/svelte-hotkeys';
  import type { WorkspaceInfo, LauncherSessionHit } from '@pimote/shared';
  import MessageSquareIcon from '@lucide/svelte/icons/message-square';
  import Layers from '@lucide/svelte/icons/layers';
  import WorkspaceBrowser from '#lib/workspaces/WorkspaceBrowser.svelte';
  import SwitchRow from './SwitchRow.svelte';
  import TerminalIcon from '@lucide/svelte/icons/terminal';
  import WorkspaceNatureIcon, { workspaceIconKind } from '#lib/components/WorkspaceNatureIcon.svelte';
  import * as Command from '#lib/components/ui/command/index.js';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { openExistingSession, openNewSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import type { GlobalLauncherActions, GlobalLauncherProps, LauncherCommand, LauncherSnapshot } from '#lib/launcher/contracts.js';
  import { getDefaultLauncherCommands } from '#lib/launcher/commands.js';
  import { onRotationLauncherRequest, type RotationLaunch } from '#lib/launcher/rotation-launcher.js';
  import { createLauncherSearch, createWsLauncherTransport } from '#lib/launcher/search-client.js';

  let { transport, getCommands, actions, debounceMs }: GlobalLauncherProps = $props();

  const defaultActions: GlobalLauncherActions = {
    async startSessionInWorkspace(workspacePath: string) {
      const response = await openNewSession(workspacePath);
      if (!response.success && !isSessionOpenCancelledResponse(response)) {
        console.error('Failed to create new session:', response.error);
      }
    },
    async openSession(hit: LauncherSessionHit) {
      if (sessionRegistry.sessions[hit.sessionId]) {
        switchToSession(hit.sessionId);
        return;
      }
      await openExistingSession(hit.sessionId, hit.workspacePath, { switchTo: true });
    },
  };

  const defaultTransport = createWsLauncherTransport();
  let open = $state(false);
  let picking = $state(false);
  let includeTasks = $state(false);
  let browser = $state.raw<Exclude<RotationLaunch, { view: 'pick' }> | null>(null);
  let queryInput = $state('');
  let inputEl = $state<HTMLInputElement | null>(null);
  let snapshot = $state<LauncherSnapshot>({
    query: { raw: '', category: 'all', prefix: null, term: '' },
    loading: false,
    error: null,
    workspaces: [],
    tasks: [],
    sessions: [],
    commands: [],
  });

  const controller = createLauncherSearch({
    transport: {
      search: (params) => (transport ?? defaultTransport).search(params),
    },
    getCommands: () => (getCommands ?? getDefaultLauncherCommands)(),
    debounceMs: untrack(() => debounceMs),
    onChange(next) {
      snapshot = next;
    },
  });

  onDestroy(() => {
    controller.dispose();
  });

  onMount(() =>
    onRotationLauncherRequest((target) => {
      if (target.view === 'pick') openLauncher(true);
      else browser = target;
    }),
  );

  function openLauncher(onlyWorkspaces = false): void {
    browser = null;
    picking = onlyWorkspaces;
    includeTasks = false;
    open = true;
    queryInput = '';
    controller.open(picking ? '#' : '');
    void tick().then(() => inputEl?.focus());
  }

  function closeLauncher(): void {
    if (!open) return;
    open = false;
    queryInput = '';
    controller.reset();
  }

  function handleOpenChange(nextOpen: boolean): void {
    if (nextOpen) openLauncher();
    else closeLauncher();
  }

  function handleQueryInput(nextValue: string): void {
    queryInput = nextValue;
    if (open) controller.setQuery(picking ? `#${nextValue}` : nextValue);
  }

  createHotkey(
    'Mod+K',
    () => {
      if (open) closeLauncher();
      else if (!browser) openLauncher();
    },
    { ignoreInputs: false },
  );

  function startSession(path: string): void {
    closeLauncher();
    void (actions ?? defaultActions).startSessionInWorkspace(path);
  }

  function selectWorkspace(workspace: WorkspaceInfo): void {
    if (workspace.taskCount === undefined) return startSession(workspace.path);
    closeLauncher();
    browser = { view: 'create', primary: workspace.path };
  }

  function selectSession(hit: LauncherSessionHit): void {
    closeLauncher();
    void (actions ?? defaultActions).openSession(hit);
  }

  function selectCommand(command: LauncherCommand): void {
    closeLauncher();
    void command.run();
  }

  function workspaceLabel(workspace: WorkspaceInfo): string {
    return workspace.persona?.name ?? workspace.name;
  }

  function sessionLabel(hit: LauncherSessionHit): string {
    const trimmedName = hit.name?.trim();
    if (trimmedName) return trimmedName;
    const trimmedMessage = hit.firstMessage.trim();
    return trimmedMessage || hit.sessionId;
  }

  function formatShortcut(shortcut: string | undefined): string {
    if (!shortcut) return '';
    return formatForDisplay(shortcut as RegisterableHotkey);
  }

  const tasks = $derived(includeTasks ? snapshot.tasks : []);
  const hasResults = $derived(snapshot.workspaces.length > 0 || tasks.length > 0 || snapshot.sessions.length > 0 || snapshot.commands.length > 0);
</script>

{#snippet commands()}
  {#if snapshot.commands.length > 0}
    <Command.Group heading="Commands">
      {#each snapshot.commands as command (command.id)}
        <Command.Item value={`command:${command.id}`} onSelect={() => selectCommand(command)}>
          <TerminalIcon class="size-4 shrink-0" />
          <span class="truncate">{command.label}</span>
          {#if command.shortcut}
            <Command.Shortcut>{formatShortcut(command.shortcut)}</Command.Shortcut>
          {/if}
        </Command.Item>
      {/each}
    </Command.Group>
  {/if}
{/snippet}

<Command.Dialog
  {open}
  onOpenChange={handleOpenChange}
  onOpenAutoFocus={(event) => {
    event.preventDefault();
    inputEl?.focus();
  }}
  shouldFilter={false}
  vimBindings={false}
  loop={true}
  title={picking ? 'New session or task' : 'Global Launcher'}
  description={picking ? 'Choose a workspace' : 'Jump to workspaces, sessions, or commands'}
>
  <Command.Input
    bind:ref={inputEl}
    value={queryInput}
    oninput={(event) => handleQueryInput(event.currentTarget.value)}
    placeholder={picking ? 'Search workspaces…' : 'Search workspaces, sessions, or type > commands, @ sessions, # workspaces...'}
    aria-label={picking ? 'Search workspaces' : 'Search workspaces, sessions, or commands'}
    class="max-md:text-base"
  />
  {#if snapshot.query.category === 'all' || snapshot.query.category === 'workspaces'}
    <div class="shrink-0 border-b px-3.5 text-[13px]">
      <SwitchRow
        label="Include task workspaces"
        checked={includeTasks}
        toggle={() => {
          includeTasks = !includeTasks;
          inputEl?.focus();
        }}
      />
    </div>
  {/if}
  <Command.List>
    {#if snapshot.error}
      <div class="text-destructive border-border border-b px-3 py-2 text-xs" role="alert">
        {snapshot.error}
      </div>
    {/if}

    {#if !hasResults}
      <Command.Empty>
        {#if snapshot.loading}
          Searching...
        {:else}
          No matching results.
        {/if}
      </Command.Empty>
    {/if}

    {#if !queryInput.trim()}{@render commands()}{/if}
    {#if snapshot.workspaces.length > 0}
      <Command.Group heading="Primary workspaces">
        {#each snapshot.workspaces as workspace (workspace.path)}
          <Command.Item value={`workspace:${workspace.path}`} onSelect={() => selectWorkspace(workspace)}>
            <WorkspaceNatureIcon kind={workspaceIconKind(workspace)} class="size-4 shrink-0" />
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="truncate font-medium">{workspaceLabel(workspace)}</span>
              <span class="text-muted-foreground truncate text-xs">{workspace.path}</span>
            </div>
            <Command.Shortcut>{workspace.taskCount === undefined ? 'New session' : 'New…'}</Command.Shortcut>
          </Command.Item>
        {/each}
      </Command.Group>
    {/if}

    {#if tasks.length}
      <Command.Group heading="Task workspaces">
        {#each tasks as task (task.id)}
          <Command.Item value={`task:${task.id}`} onSelect={() => startSession(task.path)}>
            <Layers class="size-4 shrink-0" />
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="truncate font-medium">{task.name}</span>
              <span class="text-muted-foreground truncate text-xs" title={task.primary}>{task.primary.split('/').at(-1)} · Task</span>
            </div>
            <Command.Shortcut>New session</Command.Shortcut>
          </Command.Item>
        {/each}
      </Command.Group>
    {/if}

    {#if snapshot.sessions.length > 0}
      <Command.Group heading="Sessions">
        {#each snapshot.sessions as hit (hit.sessionId)}
          <Command.Item value={`session:${hit.sessionId}`} onSelect={() => selectSession(hit)}>
            <MessageSquareIcon class="size-4 shrink-0" />
            <div class="flex min-w-0 flex-1 flex-col">
              <span class="truncate font-medium">{sessionLabel(hit)}</span>
              <span class="text-muted-foreground truncate text-xs">{hit.workspaceName}</span>
            </div>
          </Command.Item>
        {/each}
      </Command.Group>
    {/if}

    {#if queryInput.trim()}{@render commands()}{/if}
  </Command.List>
  {#if !picking}
    <div class="border-border text-muted-foreground flex items-center justify-between gap-2 border-t px-3 py-1.5 text-[11px]">
      <div class="flex flex-wrap items-center gap-2.5">
        <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">{formatShortcut('Mod+K')}</kbd> launcher</span>
        <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">?</kbd> shortcuts</span>
        <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">#</kbd> workspaces</span>
        <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">@</kbd> sessions</span>
        <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">&gt;</kbd> commands</span>
      </div>
      <span><kbd class="bg-muted rounded px-1 py-0.5 font-mono">Esc</kbd> close</span>
    </div>
  {/if}
</Command.Dialog>

{#if browser}
  <WorkspaceBrowser setup={browser.view === 'create' ? { ...browser, back: () => openLauncher(true) } : undefined} onClose={() => (browser = null)} />
{/if}
