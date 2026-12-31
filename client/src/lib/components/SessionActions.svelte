<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { Download, File, Pencil } from '@lucide/svelte';
  import ParticipantDetails from '#lib/agents/ParticipantDetails.svelte';
  import GitBranchInfo from '#lib/change-history/GitBranchInfo.svelte';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import { getHarnessLabel, hasSessionFeature } from '#lib/session-harness.js';
  import { getSessionDisplayName, getWorkingDirectoryName } from '#lib/session-summary.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import CallButton from './CallButton.svelte';
  import CardList from './CardList.svelte';
  import ComposerUsage from './ComposerUsage.svelte';
  import CopyButton from './CopyButton.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';

  let { onClose, desktop = false }: { onClose: () => void; desktop?: boolean } = $props();

  const id = $props.id();
  const rootId = $derived(sessionRegistry.viewedSessionId);
  const root = $derived(sessionRegistry.viewed);
  const rootLabel = $derived(getSessionDisplayName(root) ?? root?.workspaceName ?? 'Root conversation');
  const participants = $derived(hasSessionFeature(root, 'sharedChat') ? (root?.chat?.participants ?? []) : []);
  const downloads = $derived(root?.downloads ?? []);
  const selectedPath = $derived(rootId ? sessionRegistry.getSelectedSubagentPath(rootId) : null);
  const child = $derived(sessionRegistry.viewedSubagentAttachment);
  const session = $derived(selectedPath ? child : root);
  const workspace = $derived(
    connection.managerLabel(session?.workspacePath) ??
      session?.workspace?.agent?.name ??
      session?.workspace?.name ??
      (child ? getWorkingDirectoryName(child.workspacePath, root?.workspace) : session?.workspaceName),
  );
  $effect(() => {
    if (!connection.ready || !session?.durable || session.team) return;
    const id = session.sessionId;
    untrack(() => void sessionRegistry.sendSurfaceCommand(id, { type: 'get_session_meta' }).catch(() => {}));
  });

  const branch = $derived(hasSessionFeature(session, 'changeHistory') ? gitLabel(session?.gitBranch, session?.gitScope) : null);
  const showModel = $derived(hasSessionFeature(session, 'modelSelection'));
  const showThinking = $derived(hasSessionFeature(session, 'thinkingLevel'));
  const showUsage = $derived(hasSessionFeature(session, 'contextUsage') || hasSessionFeature(session, 'usage'));
  const showVoice = $derived(!child && serverCapabilities.voice && hasSessionFeature(session, 'voice'));
  const showInstructions = $derived(hasSessionFeature(session, 'folderInstructions'));
  const update = $derived(updateStore.showMarker ? updateStore.status : null);

  const connectionColor = $derived(
    connection.phase === 'ready'
      ? 'text-status-connected'
      : connection.phase === 'syncing'
        ? 'text-status-active'
        : connection.phase === 'backoff' || connection.phase === 'connecting'
          ? 'text-status-reconnecting'
          : 'text-status-error',
  );

  const runtime = $derived(
    [
      session?.isRestoring && (getRestoreModeLabel(session.restoreMode) ?? 'Restoring…'),
      session?.isStreaming && 'Streaming',
      session?.isCompacting && 'Compacting…',
      session?.isNavigatingTree && (session.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…'),
    ]
      .filter(Boolean)
      .join(' · ') || 'Idle',
  );

  const canEditInstructions = $derived(connection.status === 'connected' && !!session?.workspacePath && !session.isRestoring && !session.sessionId.startsWith('pending-'));

  async function openWorkspaceInstructions(): Promise<void> {
    const current = session;
    if (!canEditInstructions || !current?.workspacePath) return;
    onClose();
    await tick();
    if (current.durable) await fileEditorStore.openWorkspaceInstructions(current.workspacePath, current.workspace?.agent?.name, true);
    else await fileEditorStore.openWorkspaceInstructions(current.workspacePath);
  }
</script>

{#snippet identityRow(label: string, value: string)}
  <div>
    <dt>{label}</dt>
    <dd class="flex items-center gap-1.5">
      <span class="truncate font-mono select-all" title={value} dir="rtl"><bdi dir="ltr">{value}</bdi></span>
      <CopyButton text={value} title={`Copy ${label.toLowerCase()}`} />
    </dd>
  </div>
{/snippet}

{#snippet editInstructions()}
  <button
    type="button"
    aria-label="Edit workspace {session?.durable ? 'SOUL.md' : 'AGENTS.md'}"
    class={desktop
      ? 'hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 font-medium outline-none focus-visible:ring-2 disabled:opacity-50'
      : undefined}
    disabled={!canEditInstructions}
    onclick={() => void openWorkspaceInstructions()}
  >
    <Pencil class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    Edit {session?.durable ? 'SOUL.md' : 'AGENTS.md'}
  </button>
{/snippet}

<div class="text-foreground divide-border min-h-0 min-w-0 flex-auto divide-y overflow-y-auto overscroll-contain px-[19px] text-sm md:px-4">
  {#if desktop && showInstructions}
    <div class="-mx-2.5 py-1.5">{@render editInstructions()}</div>
  {/if}
  {#if panelStore.cards.length || downloads.length}
    <section aria-labelledby="{id}-outputs">
      <h2 id="{id}-outputs">
        Outputs{#if selectedPath}<span class="text-muted-foreground font-normal">{` · ${rootLabel}`}</span>{/if}
      </h2>
      <CardList cards={panelStore.cards} />
      {#each downloads as item (item.id)}
        <a
          class="hover:bg-accent focus-visible:ring-ring flex min-h-11 items-center gap-2.5 rounded-md py-1.5 outline-none focus-visible:ring-2 md:min-h-9"
          rel="external"
          download={item.filename}
          href={item.href}
        >
          <File class="text-muted-foreground size-[17px] shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex-1 wrap-anywhere"><span class="sr-only">Download </span>{item.filename}</span>
          <span class="text-muted-foreground shrink-0">{formatDownloadSize(item.sizeBytes)}</span>
          <Download class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
        </a>
      {/each}
    </section>
  {/if}

  {#if !desktop && !session?.durable && (!session || showModel || showThinking || showUsage)}
    <section aria-labelledby="{id}-settings">
      <h2 id="{id}-settings">Run settings</h2>
      {#if session}
        {#key session.sessionId}
          {#if showModel || showThinking}
            <div class="grid gap-2.5" class:grid-cols-2={showModel && showThinking}>
              {#if showModel}<ModelPicker variant="pane" />{/if}
              {#if showThinking}<ThinkingPicker variant="pane" />{/if}
            </div>
          {/if}
          {#if showUsage}<ComposerUsage variant="pane" />{/if}
        {/key}
      {:else}
        <p class="text-muted-foreground">Conversation unavailable.</p>
      {/if}
    </section>
  {/if}

  {#if session && !selectedPath}
    <ParticipantDetails {onClose} {desktop} />
  {/if}
  <section aria-labelledby="{id}-details">
    <h2 id="{id}-details">Conversation details</h2>
    <dl>
      {#if selectedPath && participants.length}
        <div>
          <dt>In this conversation</dt>
          <dd>{participants.join(' · ')}</dd>
        </div>
      {/if}
      {#if !desktop && !session?.team && workspace}
        <div>
          <dt>Workspace</dt>
          <dd title={session?.workspacePath}>{workspace}</dd>
        </div>
      {/if}
      {#if !desktop && rootId && branch}
        <div>
          <dt>Branch</dt>
          <dd><GitBranchInfo desktop sessionId={rootId} childSessionId={child?.sessionId} label={branch} workspace={workspace ?? undefined} /></dd>
        </div>
      {/if}
    </dl>
    {#if !desktop && session && (showVoice || showInstructions)}
      <div class="quick flex gap-2.5 pt-2.5 pb-3.5">
        {#if showVoice}
          <CallButton sessionId={session.sessionId} variant="pane-row" onAction={onClose} />
        {/if}
        {#if showInstructions}{@render editInstructions()}{/if}
      </div>
    {/if}
    <dl aria-label="Diagnostics" class="diagnostics border-border border-t pt-2 text-[13px] md:border-0 md:pt-0">
      <div>
        <dt>Connection</dt>
        <dd class={connectionColor}>{connection.phaseLabel}</dd>
      </div>
      {#if session}
        {#if !session.durable}
          <div>
            <dt>Harness</dt>
            <dd>{getHarnessLabel(session)}</dd>
          </div>
        {/if}
        {#if !session.team}
          <div>
            <dt>Runtime</dt>
            <dd>{session.durable ? 'Agent · ' : ''}{runtime}</dd>
          </div>
        {/if}
        {#if session.durable && session.model}
          <div>
            <dt>Model</dt>
            <dd>{session.model.provider}/{session.model.id}</dd>
          </div>
        {/if}
        {#if session.durable && session.backgroundCostUsd !== undefined}
          <div>
            <dt>Background cost</dt>
            <dd>{formatCostUsd(session.backgroundCostUsd)}</dd>
          </div>
        {/if}
        {@render identityRow('Conversation ID', session.sessionId)}
        {#if session.cwd}{@render identityRow('Working directory', session.cwd)}{/if}
        {#if session.sessionFile}{@render identityRow('Conversation file', session.sessionFile)}{/if}
      {/if}
      {#if update}
        <div>
          <dt>Pimote update</dt>
          <dd>
            Running {update.currentVersion} · Available {update.latestVersion}
            <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
            <a class="text-primary block underline" href={update.releaseUrl} target="_blank" rel="noopener noreferrer">View release</a>
          </dd>
        </div>
      {/if}
    </dl>
  </section>
</div>

<style>
  section {
    padding: 11px 0 8px;
  }
  h2 {
    font-size: 14px;
    font-weight: 600;
    margin-bottom: 6px;
    overflow-wrap: anywhere;
  }
  dl > div {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    min-height: 28px;
  }
  dt {
    color: var(--muted-foreground);
    flex-shrink: 0;
  }
  dd {
    min-width: 0;
    text-align: right;
    overflow-wrap: anywhere;
  }
  .diagnostics :global(.copy-button) {
    flex-shrink: 0;
    color: var(--muted-foreground);
    background: transparent;
  }
  .quick :global(button) {
    flex: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    padding: 8px;
    border-radius: 7px;
    background: var(--secondary);
    font-size: 12px;
    line-height: 1.5;
  }
  .quick :global(button:disabled) {
    opacity: 0.5;
  }
  .quick :global(button:enabled:hover),
  .diagnostics :global(.copy-button:hover) {
    background: var(--accent);
    color: var(--accent-foreground);
  }
  section :global(button:focus-visible) {
    outline: 2px solid var(--ring);
    outline-offset: 1px;
  }
  @media (max-width: 767px) {
    section {
      padding: 16px 0 10px;
    }
    dl > div {
      min-height: 33px;
    }
    .quick :global(button),
    .diagnostics :global(.copy-button) {
      min-height: 44px;
    }
    .diagnostics :global(.copy-button) {
      width: 44px;
    }
  }
</style>
