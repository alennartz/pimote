<script lang="ts">
  import { tick } from 'svelte';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Folder from '@lucide/svelte/icons/folder';
  import CallButton from './CallButton.svelte';
  import CopyButton from './CopyButton.svelte';
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';
  import { formatTokenCount, getContextTone } from '$lib/session-summary.js';
  import { getRestoreModeLabel } from '$lib/restore-status.js';
  import { connection } from '$lib/stores/connection.svelte.js';
  import { fileEditorStore } from '$lib/stores/file-editor.svelte.js';
  import { serverCapabilities } from '$lib/stores/server-capabilities.svelte.js';
  import { sessionRegistry } from '$lib/stores/session-registry.svelte.js';
  import { updateStore } from '$lib/stores/update.svelte.js';

  let { details = false, onExit }: { details?: boolean; onExit: () => void } = $props();

  const session = $derived(sessionRegistry.viewedConversation);
  const child = $derived(sessionRegistry.viewedSubagentAttachment);
  const childName = $derived(child?.path.at(-1));
  const settingsTitle = $derived(childName ? `${childName.charAt(0).toUpperCase()}${childName.slice(1)} settings` : 'Run settings');
  const childNode = $derived(child ? sessionRegistry.getSubagentNode(child.rootSessionId, child.path) : null);
  const childContextFill = $derived(child && childNode?.sessionId === child.sessionId && childNode.incarnation === child.incarnation ? (childNode.contextFill ?? null) : null);
  const contextPercent = $derived(session?.contextUsage?.percent ?? childContextFill);
  const contextWindow = $derived(session?.contextUsage?.contextWindow ?? 0);
  const estimatedTokens = $derived(contextPercent === null ? null : Math.round((contextPercent * contextWindow) / 100));
  const contextTone = $derived(getContextTone(contextPercent));
  const contextColor = $derived(contextTone === 'critical' ? 'bg-status-error' : contextTone === 'warning' ? 'bg-warning' : 'bg-primary');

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

  const canEditInstructions = $derived(connection.status === 'connected' && !!session?.folderPath && !session.isRestoring && !session.sessionId.startsWith('pending-'));

  async function openFolderInstructions(): Promise<void> {
    const folderPath = session?.folderPath;
    if (!canEditInstructions || !folderPath) return;
    onExit();
    await tick();
    await fileEditorStore.openFolderInstructions(folderPath);
  }
</script>

{#snippet diagnosticRow(label: string, value: string, color = 'text-muted-foreground')}
  <div class="border-border flex min-h-12 items-center justify-between gap-4 border-b py-2 text-base">
    <span class="shrink-0">{label}</span>
    <span class="min-w-0 text-right wrap-anywhere {color}">{value}</span>
  </div>
{/snippet}

{#snippet identityRow(label: string, value: string)}
  <div class="border-border border-b pb-2.5">
    <div class="flex items-center justify-between gap-3">
      <span class="text-muted-foreground text-sm">{label}</span>
      <CopyButton text={value} title={`Copy ${label.toLowerCase()}`} label="Copy" />
    </div>
    <div class="font-mono text-sm break-all select-all" title={value}>{value}</div>
  </div>
{/snippet}

{#if details}
  <section class="border-border border-b pb-4">
    <h2 class="mb-3 text-lg leading-6 font-semibold">Actions</h2>
    {#if !child && serverCapabilities.voice}
      <CallButton sessionId={session?.sessionId} variant="pane-row" onAction={onExit} />
    {/if}
    <button
      type="button"
      class="hover:bg-surface-hover focus-visible:ring-ring flex min-h-13 w-full items-center gap-2 rounded-sm text-left text-base outline-none focus-visible:ring-2 disabled:opacity-50"
      disabled={!canEditInstructions}
      onclick={() => void openFolderInstructions()}
    >
      <Folder class="text-primary size-5 shrink-0" aria-hidden="true" />
      <span class="flex-1 font-medium">Folder instructions</span>
      <span class="text-primary text-sm font-medium">Edit AGENTS.md</span>
      <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
    </button>
  </section>

  <section class="pt-5">
    <h2 class="mb-3 text-lg leading-6 font-semibold">Diagnostics</h2>
    {@render diagnosticRow('Connection', connection.phaseLabel, connectionColor)}
    {#if session}
      {@render diagnosticRow('Runtime', runtime)}
      {#if session.gitBranch}
        {@render diagnosticRow('Git branch', session.gitBranch)}
      {/if}
      {#if session.cwd}
        {@render identityRow('Working directory', session.cwd)}
      {/if}
      {@render identityRow('Session ID', session.sessionId)}
      {#if session.sessionFile}
        {@render identityRow('Session file', session.sessionFile)}
      {/if}
    {/if}
    {#if updateStore.showMarker && updateStore.status}
      {@const update = updateStore.status}
      <div class="border-border flex justify-between gap-4 border-b py-3">
        <span>Pimote update</span>
        <div class="text-muted-foreground flex flex-col items-end gap-1 text-right text-sm">
          <span>Running {update.currentVersion}</span>
          <span>Available {update.latestVersion}</span>
          <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
          <a class="text-primary underline" href={update.releaseUrl} target="_blank" rel="noopener noreferrer">View release</a>
        </div>
      </div>
    {/if}
  </section>
{:else}
  <section>
    <h2 class="mb-2 text-lg leading-6 font-semibold">{settingsTitle}</h2>
    <div class="grid grid-cols-[minmax(0,3fr)_minmax(0,2fr)] gap-4">
      {#key session?.sessionId}
        <ModelPicker variant="pane" />
        <div class="border-border border-l pl-4">
          <ThinkingPicker variant="pane" />
        </div>
      {/key}
    </div>
    {#if contextPercent !== null || contextWindow > 0}
      <div class="mt-3 grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-3 text-sm tabular-nums">
        <span class="text-muted-foreground">Context</span>
        {#if contextPercent !== null}
          {@const displayPercent = Math.round(contextPercent)}
          <span class="font-medium">{displayPercent}%</span>
          <div
            role="progressbar"
            aria-label="Context window usage"
            aria-valuenow={Math.min(100, Math.max(0, displayPercent))}
            aria-valuetext={`${displayPercent}%`}
            class="bg-border h-1 overflow-hidden rounded-full"
          >
            <div class="h-full rounded-full {contextColor}" style:width={`${Math.min(100, Math.max(0, contextPercent))}%`}></div>
          </div>
        {:else}
          <span class="text-muted-foreground"><span aria-hidden="true">—</span><span class="sr-only">Usage unknown</span></span>
          <span class="bg-border h-1 rounded-full" aria-hidden="true"></span>
        {/if}
        {#if contextWindow > 0}
          <span class="text-muted-foreground pl-2" title="Estimated context tokens">
            {estimatedTokens === null ? '?' : formatTokenCount(estimatedTokens)} / {formatTokenCount(contextWindow)}
          </span>
        {/if}
      </div>
    {/if}
  </section>
{/if}
