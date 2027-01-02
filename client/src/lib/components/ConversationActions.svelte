<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { Download, File, Pencil } from '@lucide/svelte';
  import InlineUser from './InlineUser.svelte';
  import ParticipantDetails from '#lib/agents/ParticipantDetails.svelte';
  import GitBranchInfo from '#lib/change-history/GitBranchInfo.svelte';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import { formatCostUsd } from '#lib/cost-disclosure.js';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import { getHarnessLabel, hasConversationFeature } from '#lib/conversation-harness.js';
  import { getConversationDisplayName, getWorkingDirectoryName } from '#lib/conversation-summary.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import CallButton from './CallButton.svelte';
  import CardList from './CardList.svelte';
  import ComposerUsage from './ComposerUsage.svelte';
  import CopyButton from './CopyButton.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';

  let { onClose, desktop = false }: { onClose: () => void; desktop?: boolean } = $props();

  const id = $props.id();
  const rootId = $derived(conversationRegistry.viewedConversationId);
  const root = $derived(conversationRegistry.viewed);
  const rootLabel = $derived(getConversationDisplayName(root) ?? root?.workspaceName ?? 'Root conversation');
  const participants = $derived(hasConversationFeature(root, 'sharedChat') ? (root?.chat?.participants ?? []) : []);
  const downloads = $derived(root?.downloads ?? []);
  const selectedPath = $derived(rootId ? conversationRegistry.getSelectedSubagentPath(rootId) : null);
  const child = $derived(conversationRegistry.viewedSubagentAttachment);
  const conversation = $derived(selectedPath ? child : root);
  const workspace = $derived(
    connection.managerLabel(conversation?.workspacePath) ??
      conversation?.workspace?.agent?.name ??
      conversation?.workspace?.name ??
      (child ? getWorkingDirectoryName(child.workspacePath, root?.workspace) : conversation?.workspaceName),
  );
  $effect(() => {
    if (!connection.ready || !conversation?.durable || conversation.team) return;
    const id = conversation.conversationId;
    untrack(() => void conversationRegistry.sendSurfaceCommand(id, { type: 'get_conversation_meta' }).catch(() => {}));
  });

  const branch = $derived(hasConversationFeature(conversation, 'changeHistory') ? gitLabel(conversation?.gitBranch, conversation?.gitScope) : null);
  const showModel = $derived(hasConversationFeature(conversation, 'modelSelection'));
  const showThinking = $derived(hasConversationFeature(conversation, 'thinkingLevel'));
  const showUsage = $derived(hasConversationFeature(conversation, 'contextUsage') || hasConversationFeature(conversation, 'usage'));
  const showVoice = $derived(!child && serverCapabilities.voice && hasConversationFeature(conversation, 'voice'));
  const showInstructions = $derived(hasConversationFeature(conversation, 'folderInstructions'));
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
      conversation?.isRestoring && (getRestoreModeLabel(conversation.restoreMode) ?? 'Restoring…'),
      conversation?.isStreaming && 'Streaming',
      conversation?.isCompacting && 'Compacting…',
      conversation?.isNavigatingTree && (conversation.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…'),
    ]
      .filter(Boolean)
      .join(' · ') || 'Idle',
  );

  const canEditInstructions = $derived(
    connection.status === 'connected' && !!conversation?.workspacePath && !conversation.isRestoring && !conversation.conversationId.startsWith('pending-'),
  );

  async function openWorkspaceInstructions(): Promise<void> {
    const current = conversation;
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
    aria-label="Edit workspace {conversation?.durable ? 'SOUL.md' : 'AGENTS.md'}"
    class={desktop
      ? 'hover:bg-accent focus-visible:ring-ring flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 font-medium outline-none focus-visible:ring-2 disabled:opacity-50'
      : undefined}
    disabled={!canEditInstructions}
    onclick={() => void openWorkspaceInstructions()}
  >
    <Pencil class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    Edit {conversation?.durable ? 'SOUL.md' : 'AGENTS.md'}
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

  {#if !desktop && (!conversation || showModel || showThinking || showUsage)}
    <section aria-labelledby="{id}-settings">
      <h2 id="{id}-settings">Run settings</h2>
      {#if conversation}
        {#key conversation.conversationId}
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

  {#if conversation && !selectedPath}
    <ParticipantDetails {onClose} {desktop} />
  {/if}
  <section aria-labelledby="{id}-details">
    <h2 id="{id}-details">Conversation details</h2>
    <dl>
      {#if selectedPath && participants.length}
        <div>
          <dt>In this conversation</dt>
          <dd>
            {#each participants as username, i (username)}{i ? ' · ' : ''}<InlineUser {username} conversationId={root?.conversationId} />{/each}
          </dd>
        </div>
      {/if}
      {#if !desktop && !conversation?.team && workspace}
        <div>
          <dt>Workspace</dt>
          <dd title={conversation?.workspacePath}>{workspace}</dd>
        </div>
      {/if}
      {#if !desktop && rootId && branch}
        <div>
          <dt>Branch</dt>
          <dd><GitBranchInfo desktop conversationId={rootId} childConversationId={child?.conversationId} label={branch} workspace={workspace ?? undefined} /></dd>
        </div>
      {/if}
    </dl>
    {#if !desktop && conversation && (showVoice || showInstructions)}
      <div class="quick flex gap-2.5 pt-2.5 pb-3.5">
        {#if showVoice}
          <CallButton conversationId={conversation.conversationId} variant="pane-row" onAction={onClose} />
        {/if}
        {#if showInstructions}{@render editInstructions()}{/if}
      </div>
    {/if}
    <dl aria-label="Diagnostics" class="diagnostics border-border border-t pt-2 text-[13px] md:border-0 md:pt-0">
      <div>
        <dt>Connection</dt>
        <dd class={connectionColor}>{connection.phaseLabel}</dd>
      </div>
      {#if conversation}
        {#if !conversation.durable}
          <div>
            <dt>Harness</dt>
            <dd>{getHarnessLabel(conversation)}</dd>
          </div>
        {/if}
        {#if !conversation.team}
          <div>
            <dt>Runtime</dt>
            <dd>{conversation.durable ? 'Agent · ' : ''}{runtime}</dd>
          </div>
        {/if}
        {#if desktop && conversation.durable && conversation.model}
          <div>
            <dt>Model</dt>
            <dd>{conversation.model.provider}/{conversation.model.id}</dd>
          </div>
        {/if}
        {#if conversation.durable && conversation.backgroundCostUsd !== undefined}
          <div>
            <dt>Background cost</dt>
            <dd>{formatCostUsd(conversation.backgroundCostUsd)}</dd>
          </div>
        {/if}
        {@render identityRow('Conversation ID', conversation.conversationId)}
        {#if conversation.cwd}{@render identityRow('Working directory', conversation.cwd)}{/if}
        {#if conversation.sessionFile}{@render identityRow('Pi session file', conversation.sessionFile)}{/if}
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
