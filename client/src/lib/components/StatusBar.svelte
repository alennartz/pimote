<script lang="ts">
  import { ArrowLeft, Ellipsis, FilePen, PanelRight, Users } from '@lucide/svelte';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import { downloadUi } from '#lib/stores/download-ui.svelte.js';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { getSessionDisplayName, getWorkingDirectoryName } from '#lib/session-summary.js';
  import { sessionPrice } from '#lib/session-price.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import { getAppName } from '#lib/branding.js';
  import { createDelayedIndicator } from '#lib/navigation-indicator.svelte.js';
  import GitBranchInfo from '#lib/change-history/GitBranchInfo.svelte';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';
  import DesktopSessionTitle from './DesktopSessionTitle.svelte';
  import SessionRotationControls from './SessionRotationControls.svelte';
  import DownloadInbox from './DownloadInbox.svelte';
  import BrowserLink from './BrowserLink.svelte';

  let { browserPreview = false }: { browserPreview?: boolean } = $props();
  const rootId = $derived(sessionRegistry.viewedSessionId);
  const conversation = $derived(sessionRegistry.viewedConversation);
  const activeChild = $derived(sessionRegistry.viewedSubagentAttachment);
  const selectedChildPath = $derived(rootId ? sessionRegistry.getSelectedSubagentPath(rootId) : null);
  const branchLabel = $derived(selectedChildPath && !activeChild ? null : gitLabel(conversation?.gitBranch, conversation?.gitScope));
  const sessionDisplayName = $derived(activeChild ? activeChild.path.join('/') : (getSessionDisplayName(conversation) ?? 'New session'));
  const workspace = $derived(sessionRegistry.viewed?.workspace);
  const directoryName = $derived(getWorkingDirectoryName(conversation?.cwd, workspace) ?? (activeChild ? null : workspace?.name));
  const task = $derived(activeChild ? undefined : rotation.snapshot.tasks.find((item) => item.path === conversation?.workspacePath));
  const primaryName = $derived(getWorkingDirectoryName(task?.primary));
  const participants = $derived(activeChild ? [] : (conversation?.chat?.participants ?? []));
  const cost = $derived(activeChild ? (activeChild.lifetimeCostUsd ?? sessionRegistry.viewedSubagentNode?.usage.cost) : conversation?.lifetimeCostUsd);
  const price = $derived(sessionPrice(cost, rotation.snapshot.costBands));

  const hierarchy = $derived(rootId ? sessionRegistry.subagentRoots?.[rootId] : null);
  const panelCount = $derived(hierarchy?.nodes.length || panelStore.cards.length || hierarchy?.boards.teams.length);
  const panelOpen = $derived(panelStore.isDrawer ? panelStore.open : !panelStore.collapsed);
  const panelLabel = $derived(panelOpen ? 'Hide panels' : 'Show panels');
  const unread = $derived(hierarchy?.boards.unread ?? 0);
  const unreadId = $props.id();

  const navigationIndicator = createDelayedIndicator(() => conversation?.isNavigatingTree ?? false);
  $effect(() => {
    navigationIndicator.update();
    return () => navigationIndicator.stop();
  });

  const activity = $derived(
    navigationIndicator.visible ? (conversation?.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…') : conversation?.isCompacting ? 'Compacting…' : null,
  );
  const connectionLabel = $derived(conversation?.isRestoring ? getRestoreModeLabel(conversation.restoreMode) : connection.phaseLabel);
  const connectionColor = $derived(
    connection.phase === 'ready'
      ? 'bg-status-connected'
      : connection.phase === 'syncing'
        ? 'bg-status-active'
        : connection.phase === 'backoff' || connection.phase === 'connecting'
          ? 'bg-status-reconnecting'
          : 'bg-status-error',
  );
  const update = $derived(updateStore.showMarker ? updateStore.status : null);
  const downloads = $derived(!activeChild && conversation?.downloads.length);
  let actionsOpen = $state(false);
  $effect(() => {
    if (downloads && downloadUi.inboxOpenSessionId === rootId) actionsOpen = true;
  });

  async function closeChildSurface(): Promise<void> {
    const id = rootId;
    if (!id || !selectedChildPath) return;
    await sessionRegistry.closeSubagentView(id, selectedChildPath);
    sessionRegistry.selectSubagentView(id, null);
  }

  const icon = 'hover:bg-accent hover:text-foreground relative flex size-8 shrink-0 items-center justify-center rounded-md transition-colors';
</script>

<div data-session-navigation class="text-muted-foreground @container relative z-30 shrink-0 text-[13px]">
  <div class="flex min-h-14 items-center gap-0.5 px-2 @max-[440px]:flex-wrap @max-[440px]:py-1 @2xl:gap-1 @2xl:px-[18px]">
    {#if activeChild}
      <button type="button" class={icon} title="Close child view" aria-label="Close child view" onclick={() => void closeChildSurface()}>
        <ArrowLeft class="size-4" />
      </button>
    {/if}
    <div class="flex max-w-[60%] min-w-0 items-center gap-1 @max-[440px]:max-w-[calc(100%-110px)] @max-[440px]:basis-full">
      {#if task}
        {#if primaryName}
          <span class="max-w-[28%] truncate" title={task.primary}><span class="sr-only">Primary workspace: </span>{primaryName}</span>
          <span class="px-1 opacity-45" aria-hidden="true">/</span>
        {/if}
        <span class="max-w-[32%] truncate" title={task.path}><span class="sr-only">Task: </span>{task.name}</span>
        <span class="px-1 opacity-45" aria-hidden="true">/</span>
      {:else if directoryName}
        <span class="max-w-[40%] shrink-0 truncate" title={conversation?.cwd ?? workspace?.path}>
          <span class="sr-only">{conversation?.cwd ? 'Working directory' : 'Workspace'}: </span>{directoryName}
        </span>
        <span class="px-1 opacity-45" aria-hidden="true">/</span>
      {/if}
      {#if activeChild}
        <span class="text-foreground truncate font-semibold" title={sessionDisplayName}>{sessionDisplayName}</span>
      {:else if conversation}
        {#key conversation.sessionId}
          <DesktopSessionTitle
            sessionId={conversation.sessionId}
            workspacePath={conversation.workspacePath}
            sessionName={conversation.sessionName}
            displayName={sessionDisplayName}
          />
        {/key}
      {/if}
    </div>
    {#key rootId}
      <SessionRotationControls />
    {/key}
    <div class="flex-1"></div>
    {#if participants.length > 1}
      <div class="flex max-w-32 min-w-4 items-center gap-1" title={`In this session: ${participants.join(', ')}`}>
        <Users class="size-4 shrink-0" aria-hidden="true" />
        <span class="truncate @max-3xl:sr-only"><span class="sr-only">In this session: </span>{participants.join(', ')}</span>
      </div>
    {/if}
    {#if activity}
      <span role="status" class="flex shrink-0 items-center gap-1.5" title={activity}>
        <span class="bg-status-active size-2 animate-pulse rounded-full"></span>
        <span class="@max-2xl:sr-only">{activity}</span>
      </span>
    {/if}
    {#if price}
      <span
        class="mx-1 shrink-0 text-[15px] font-[640] tracking-tight whitespace-nowrap tabular-nums @2xl:mx-3"
        data-band={price.band}
        style:color={price.color}
        title={activeChild ? 'Child cost' : 'Total session cost'}
      >
        {#if activeChild}
          {price.label}
        {:else}
          <CostBreakdownPopover
            totalCostUsd={cost}
            breakdown={conversation?.usageBreakdown}
            contextLabel="Session"
            align="end"
            triggerLabel={`Session: ${price.label}. Show cost breakdown`}
            triggerClass="hover:bg-accent cursor-pointer rounded-md px-1 py-1"
          >
            {#snippet trigger()}{price.label}{/snippet}
          </CostBreakdownPopover>
        {/if}
      </span>
    {/if}
    {#if rootId && branchLabel}
      <div class="flex max-w-[25%] min-w-8">
        <GitBranchInfo desktop sessionId={rootId} childSessionId={activeChild?.sessionId} label={branchLabel} workspace={directoryName ?? undefined} />
      </div>
    {/if}
    {#if !activeChild && !browserPreview}<BrowserLink />{/if}
    <Popover.Root bind:open={actionsOpen}>
      <Popover.Trigger class={icon} title="Session actions" aria-label="Session actions">
        <Ellipsis class="size-[17px]" />
        {#if connection.phase !== 'ready' || conversation?.isRestoring}
          <span class="absolute top-0 right-0 size-2 animate-pulse rounded-full {connectionColor}" title={connectionLabel}><span class="sr-only">{connectionLabel}</span></span>
        {:else if update || downloads}
          <span class="bg-primary absolute top-0 right-0 size-2 rounded-full"></span>
        {/if}
      </Popover.Trigger>
      <Popover.Content align="end" class="flex w-56 flex-col items-stretch gap-1 p-1.5" aria-label="Session actions">
        <button
          type="button"
          class="hover:bg-accent flex h-8 items-center gap-2 rounded-md px-2 text-xs disabled:opacity-50"
          aria-label="Edit workspace AGENTS.md"
          disabled={connection.status !== 'connected' || !conversation?.workspacePath || conversation.isRestoring || conversation.sessionId.startsWith('pending-')}
          onclick={() => {
            actionsOpen = false;
            void fileEditorStore.openWorkspaceInstructions(conversation!.workspacePath);
          }}
        >
          <FilePen class="size-4" /> Edit AGENTS.md
        </button>
        {#if downloads}<DownloadInbox />{/if}
        {#if update}
          <div class="px-2 py-1 text-xs" title={`${getAppName()} update: running ${update.currentVersion}, available ${update.latestVersion}`}>
            Running {update.currentVersion} → {update.latestVersion}
            <!-- eslint-disable svelte/no-navigation-without-resolve -->
            <a class="text-primary underline" href={update.releaseUrl} target="_blank" rel="noopener noreferrer">View release</a>
            <!-- eslint-enable svelte/no-navigation-without-resolve -->
          </div>
        {/if}
        <div class="border-border text-muted-foreground flex items-center gap-2 border-t px-2 py-1.5 text-xs">
          <span class="size-2 rounded-full {connectionColor}"></span>
          {connectionLabel}
        </div>
      </Popover.Content>
    </Popover.Root>
    {#if panelCount}
      <button
        type="button"
        class={icon}
        title={panelLabel}
        aria-label={panelLabel}
        aria-pressed={panelOpen}
        aria-describedby={unread ? unreadId : undefined}
        onclick={() => (panelStore.isDrawer ? panelStore.togglePanel() : panelStore.toggleCollapsed())}
      >
        <PanelRight class="size-[17px]" />
        {#if unread}
          <span id={unreadId} class="sr-only">{unread} unread team posts</span>
          <span
            class="bg-primary text-primary-foreground absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-semibold tabular-nums"
            title={`${unread} unread team posts`}
          >
            {unread > 99 ? '99+' : unread}
          </span>
        {:else}
          <span class="text-muted-foreground bg-muted absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium">{panelCount}</span>
        {/if}
      </button>
    {/if}
  </div>
</div>
