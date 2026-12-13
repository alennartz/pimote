<script lang="ts">
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import { Separator } from '#lib/components/ui/separator/index.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import FilePen from '@lucide/svelte/icons/file-pen';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import { getContextDisplay, getContextTone, getSessionDisplayName, getWorkingDirectoryName } from '#lib/session-summary.js';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import { getAppName } from '#lib/branding.js';
  import { Folder, House, Users } from '@lucide/svelte';
  import GitBranchInfo from '#lib/change-history/GitBranchInfo.svelte';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import SessionRenameDialog from './SessionRenameDialog.svelte';
  import CallButton from './CallButton.svelte';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import DownloadInbox from './DownloadInbox.svelte';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import BrowserLink from './BrowserLink.svelte';
  import PanelRight from '@lucide/svelte/icons/panel-right';
  import X from '@lucide/svelte/icons/x';
  import { createDelayedIndicator } from '#lib/navigation-indicator.svelte.js';

  const navigationIndicator = createDelayedIndicator(() => sessionRegistry.viewedConversation?.isNavigatingTree ?? false);

  $effect(() => {
    navigationIndicator.update();
    return () => navigationIndicator.stop();
  });

  let restoreLabel = $derived(sessionRegistry.viewedConversation?.isRestoring ? getRestoreModeLabel(sessionRegistry.viewedConversation.restoreMode) : null);
  let connectionLabel = $derived(restoreLabel ?? connection.phaseLabel);

  let connectionColor = $derived(
    connection.phase === 'ready'
      ? 'bg-status-connected'
      : connection.phase === 'syncing'
        ? 'bg-status-active'
        : connection.phase === 'backoff' || connection.phase === 'connecting'
          ? 'bg-status-reconnecting'
          : 'bg-status-error',
  );

  let activeChild = $derived(sessionRegistry.viewedSubagentAttachment);
  let isChildSurface = $derived(Boolean(activeChild));
  const participants = $derived(!isChildSurface ? (sessionRegistry.viewedConversation?.chat?.participants ?? []) : []);
  let childCostUsd = $derived(activeChild?.lifetimeCostUsd ?? sessionRegistry.viewedSubagentNode?.usage.cost);
  let childCostDisplay = $derived(childCostUsd === undefined ? null : formatCostUsd(childCostUsd));
  let contextPercent = $derived(sessionRegistry.viewedConversation?.contextUsage?.percent);

  let contextDisplay = $derived(getContextDisplay(sessionRegistry.viewedConversation));

  let contextColor = $derived(getContextTone(contextPercent) === 'normal' ? 'text-muted-foreground' : 'text-foreground');

  let sessionDisplayName = $derived(activeChild ? activeChild.path.join('/') : getSessionDisplayName(sessionRegistry.viewedConversation));
  let cwd = $derived(sessionRegistry.viewedConversation?.cwd);
  let directoryName = $derived(getWorkingDirectoryName(cwd, sessionRegistry.viewed?.workspace));
  const hierarchy = $derived(sessionRegistry.viewedSessionId ? sessionRegistry.subagentRoots?.[sessionRegistry.viewedSessionId] : null);
  const boardCount = $derived(hierarchy?.boards.teams.length ?? 0);
  const unread = $derived(hierarchy?.boards.unread ?? 0);
  const unreadId = $props.id();
  let selectedChildPath = $derived(sessionRegistry.viewedSessionId ? sessionRegistry.getSelectedSubagentPath(sessionRegistry.viewedSessionId) : null);
  let branchLabel = $derived(selectedChildPath && !activeChild ? null : gitLabel(sessionRegistry.viewedConversation?.gitBranch, sessionRegistry.viewedConversation?.gitScope));

  async function closeChildSurface(): Promise<void> {
    const rootId = sessionRegistry.viewedSessionId;
    const path = rootId ? sessionRegistry.getSelectedSubagentPath?.(rootId) : null;
    if (!rootId || !path) return;
    await sessionRegistry.closeSubagentView?.(rootId, path);
    sessionRegistry.selectSubagentView?.(rootId, null);
  }
</script>

<div data-session-navigation class="border-border bg-muted/30 text-muted-foreground relative z-30 shrink-0 border-b text-xs">
  <div class="flex h-9 items-center gap-1 px-2">
    <!-- Root navigation stays available on the root surface. Child views close
         explicitly and return to the root without changing the URL. -->
    {#if isChildSurface}
      <button
        class="text-muted-foreground hover:text-foreground hover:bg-accent flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
        title="Close child view"
        aria-label="Close child view"
        onclick={() => void closeChildSurface()}
      >
        <X class="size-4" />
      </button>
    {:else}
      <button
        class="text-muted-foreground hover:text-foreground hover:bg-accent flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
        title="Back to dashboard"
        aria-label="Back to dashboard"
        onclick={() => sessionRegistry.goHome()}
      >
        <House class="size-4" />
      </button>
    {/if}

    <Separator orientation="vertical" class="mx-0.5 h-4" />

    <!-- Model picker -->
    <ModelPicker />

    <Separator orientation="vertical" class="mx-0.5 h-4" />

    <!-- Thinking level picker -->
    <ThinkingPicker />

    {#if directoryName || sessionDisplayName}
      <Separator orientation="vertical" class="mx-0.5 h-4" />
    {/if}
    <div class="flex min-w-0 flex-1 items-center gap-1">
      {#if directoryName}
        <span class="flex max-w-[40%] shrink-0 items-center gap-1" title={cwd}>
          <Folder class="size-3 shrink-0" aria-hidden="true" />
          <span class="truncate"><span class="sr-only">Working directory: </span>{directoryName}</span>
        </span>
        {#if sessionDisplayName}<span aria-hidden="true">·</span>{/if}
      {/if}
      {#if isChildSurface}
        <span class="min-w-0 truncate">{sessionDisplayName}</span>
      {:else if sessionDisplayName}
        <SessionRenameDialog
          sessionId={sessionRegistry.viewedConversation?.sessionId}
          workspacePath={sessionRegistry.viewedConversation?.workspacePath}
          sessionName={sessionRegistry.viewedConversation?.sessionName}
          displayName={sessionDisplayName}
        >
          {#snippet children({ openRenameDialog })}
            <button
              type="button"
              class="text-muted-foreground hover:text-foreground min-w-0 flex-1 truncate text-left text-xs transition-colors select-none"
              title={`Rename session: ${sessionDisplayName}`}
              onclick={openRenameDialog}
            >
              {sessionDisplayName}
            </button>
          {/snippet}
        </SessionRenameDialog>
      {/if}
    </div>

    {#if participants.length > 1}
      <div class="text-muted-foreground flex max-w-32 min-w-0 items-center gap-1" title={`In this session: ${participants.join(', ')}`}>
        <Users class="size-3 shrink-0" aria-hidden="true" />
        <span class="truncate"><span class="sr-only">In this session: </span>{participants.join(', ')}</span>
      </div>
    {/if}

    <!-- Context usage -->
    {#if contextDisplay}
      <span class="flex items-center gap-1 {contextColor}" title="Context window usage">
        {contextDisplay}
      </span>
    {/if}

    <!-- Session cost -->
    {#if isChildSurface}
      {#if childCostDisplay}<span class="text-muted-foreground" title="Child cost">{childCostDisplay}</span>{/if}
    {:else if sessionRegistry.viewedConversation}
      <CostBreakdownPopover
        totalCostUsd={sessionRegistry.viewedConversation.lifetimeCostUsd}
        breakdown={sessionRegistry.viewedConversation.usageBreakdown}
        contextLabel="Session"
      />
    {/if}

    {#if sessionRegistry.viewedSessionId && branchLabel}
      <GitBranchInfo sessionId={sessionRegistry.viewedSessionId} childSessionId={activeChild?.sessionId} label={branchLabel} />
      <Separator orientation="vertical" class="mx-0.5 h-4" />
    {/if}

    {#if !isChildSurface && sessionRegistry.viewedConversation?.downloads.length}
      <Separator orientation="vertical" class="mx-0.5 h-4" />
      <DownloadInbox />
    {/if}

    <Button
      variant="ghost"
      size="xs"
      class="text-muted-foreground hover:text-foreground gap-1"
      title="Edit workspace AGENTS.md"
      aria-label="Edit workspace AGENTS.md"
      disabled={connection.status !== 'connected' ||
        !sessionRegistry.viewedConversation?.workspacePath ||
        sessionRegistry.viewedConversation.isRestoring ||
        sessionRegistry.viewedConversation.sessionId.startsWith('pending-')}
      onclick={() => void fileEditorStore.openWorkspaceInstructions(sessionRegistry.viewedConversation!.workspacePath)}
    >
      <FilePen class="size-3" />
      AGENTS.md
    </Button>

    {#if !isChildSurface}
      <BrowserLink />
      <!-- Voice call button (hidden when the server has voice disabled) -->
      {#if serverCapabilities.voice}
        <CallButton sessionId={sessionRegistry.viewedConversation?.sessionId} />
      {/if}
    {/if}

    <!-- Streaming indicator -->
    {#if sessionRegistry.viewedConversation?.isStreaming}
      <Badge variant="secondary" class="gap-1.5 text-xs">
        <span class="relative flex size-2">
          <span class="bg-status-connected absolute inline-flex size-full animate-ping rounded-full opacity-75"></span>
          <span class="bg-status-connected relative inline-flex size-2 rounded-full"></span>
        </span>
        Streaming
      </Badge>
    {/if}

    <!-- Compacting indicator -->
    {#if sessionRegistry.viewedConversation?.isCompacting}
      <Badge variant="secondary" class="gap-1 text-xs">
        <span class="relative flex size-2">
          <span class="bg-status-reconnecting absolute inline-flex size-full animate-ping rounded-full opacity-75"></span>
          <span class="bg-status-reconnecting relative inline-flex size-2 rounded-full"></span>
        </span>
        Compacting…
      </Badge>
    {/if}

    <!-- Tree navigation indicator -->
    {#if navigationIndicator.visible}
      <Badge variant="secondary" class="gap-1 text-xs">
        <span class="relative flex size-2">
          <span class="bg-status-active absolute inline-flex size-full animate-ping rounded-full opacity-75"></span>
          <span class="bg-status-active relative inline-flex size-2 rounded-full"></span>
        </span>
        {sessionRegistry.viewedConversation?.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…'}
      </Badge>
    {/if}

    {#if updateStore.showMarker}
      {@const updateStatus = updateStore.status}
      {#if updateStatus}
        <Separator orientation="vertical" class="mx-0.5 h-4" />
        <div class="flex items-center gap-1.5" title={`${getAppName()} update: running ${updateStatus.currentVersion}, available ${updateStatus.latestVersion}`}>
          <span>Running {updateStatus.currentVersion} → {updateStatus.latestVersion}</span>
          <!-- updateStatus.releaseUrl is a server-supplied external release URL, not a SPA route, so resolve() does not apply. -->
          <!-- eslint-disable svelte/no-navigation-without-resolve -->
          <a class="text-primary hover:text-primary/85 underline" href={updateStatus.releaseUrl} target="_blank" rel="noopener noreferrer">View release</a>
          <!-- eslint-enable svelte/no-navigation-without-resolve -->
        </div>
      {/if}
    {/if}

    <!-- Connection status -->
    <div class="flex items-center gap-1.5" title={connectionLabel}>
      <span class="relative flex size-2">
        {#if connection.phase === 'syncing' || connection.phase === 'connecting'}
          <span class="absolute inline-flex size-full animate-ping rounded-full {connectionColor} opacity-75"></span>
        {/if}
        <span class="relative inline-flex size-2 rounded-full {connectionColor}"></span>
      </span>
      <span class="text-xs">{connectionLabel}</span>
    </div>

    <!-- Hierarchy-first panel toggle -->
    {#if panelStore.hasCards || hierarchy?.nodes.length || boardCount}
      <Separator orientation="vertical" class="mx-0.5 h-4" />
      <button
        type="button"
        class="text-muted-foreground hover:text-foreground hover:bg-accent relative flex size-7 shrink-0 items-center justify-center rounded-md transition-colors"
        title={panelStore.isDrawer ? (panelStore.open ? 'Hide panels' : 'Show panels') : panelStore.collapsed ? 'Show panels' : 'Hide panels'}
        aria-label={panelStore.isDrawer ? (panelStore.open ? 'Hide panels' : 'Show panels') : panelStore.collapsed ? 'Show panels' : 'Hide panels'}
        aria-pressed={panelStore.isDrawer ? panelStore.open : !panelStore.collapsed}
        aria-describedby={unread ? unreadId : undefined}
        onclick={() => (panelStore.isDrawer ? panelStore.togglePanel() : panelStore.toggleCollapsed())}
      >
        <PanelRight class="size-4" />
        {#if unread}
          <span id={unreadId} class="sr-only">{unread} unread team posts</span>
          <span
            class="bg-primary text-primary-foreground absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-semibold tabular-nums"
            title={`${unread} unread team posts`}
          >
            {unread > 99 ? '99+' : unread}
          </span>
        {:else}
          <span class="text-muted-foreground bg-muted absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-center text-[10px] leading-4 font-medium">
            {hierarchy?.nodes.length || panelStore.cards.length || boardCount}
          </span>
        {/if}
      </button>
    {/if}
  </div>
</div>
