<script lang="ts">
  import { onDestroy } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import type { AgentPath, SubagentNodeSnapshot } from '@pimote/shared';
  import { usageBreakdownForNode, usageTokensForNode } from '#lib/usage-summary.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { projectSubagentPanelRows, type SubagentPanelRow } from '#lib/subagent-view-state.js';
  import { openAgentChat } from '#lib/open-agent-chat.js';
  import { getContextTone, getSessionDisplayName } from '#lib/session-summary.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { ContextMenu } from 'bits-ui';
  import { Check, ChevronRight, Copy, Hand, Inbox, MessageSquare, OctagonX, Trash2, X } from '@lucide/svelte';
  import AgentChip from './AgentChip.svelte';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';

  let { rootSessionId, onOpenChat }: { rootSessionId: string; onOpenChat?: (path: AgentPath) => void } = $props();
  const paneId = $props.id();
  const mobile = $derived(isMobileViewport());
  const rootSession = $derived(sessionRegistry.sessions[rootSessionId]);
  const rootState = $derived(sessionRegistry.subagentRoots[rootSessionId]);
  const rootLabel = $derived(getSessionDisplayName(rootSession) ?? rootSession?.workspaceName ?? 'Root session');
  const viewing = $derived(sessionRegistry.viewedSessionId === rootSessionId);
  const selectedPath = $derived(viewing ? sessionRegistry.getSelectedSubagentPath(rootSessionId) : null);
  let inspectedPath = $derived<AgentPath | null>(mobile ? null : selectedPath);
  const inspectorNode = $derived(inspectedPath && sessionRegistry.getSubagentNode(rootSessionId, inspectedPath));
  const openChildPaths = $derived(
    sessionRegistry
      .getSubagentAttachments(rootSessionId)
      .filter((view) => !view.closed)
      .map((view) => view.path),
  );
  const rows = $derived(projectSubagentPanelRows({ nodes: rootState?.nodes ?? [] }, { inspectedPath, openChildPaths }));
  const agentRowsByParent = $derived(groupAgentRows(rows));
  const working = $derived(rows.filter((row) => isInterruptible(row.metadata.state)).length);
  let busy = $state(false);
  let actionError = $state('');
  let teardown = $state<{ rootSessionId: string; node: SubagentNodeSnapshot } | null>(null);

  $effect(() => {
    if (!teardown) return;
    const { node } = teardown;
    if (teardown.rootSessionId !== rootSessionId || sessionRegistry.getSubagentNode(rootSessionId, node.path)?.incarnation !== node.incarnation) teardown = null;
  });

  let openMenuKey = $state<string | null>(null);
  let copiedKey = $state<string | null>(null);
  let copiedKeyTimer: ReturnType<typeof setTimeout> | null = null;

  /** Copy a child session id and hold the menu open for the confirmation. */
  async function copyIdentity(key: string, sessionId: string | undefined, event: Event): Promise<void> {
    if (!sessionId) return;
    event.preventDefault();
    try {
      await navigator.clipboard.writeText(sessionId);
    } catch {
      return;
    }
    copiedKey = key;
    if (copiedKeyTimer) clearTimeout(copiedKeyTimer);
    copiedKeyTimer = setTimeout(() => {
      copiedKey = null;
      if (openMenuKey === key) openMenuKey = null;
    }, 900);
  }

  function setMenuOpen(key: string, open: boolean): void {
    if (open) {
      openMenuKey = key;
    } else if (openMenuKey === key) {
      openMenuKey = null;
    }
  }

  onDestroy(() => {
    if (copiedKeyTimer) clearTimeout(copiedKeyTimer);
  });

  function identityId(path: AgentPath): string {
    return `${paneId}-agent-${encodeURIComponent(pathLabel(path))}`;
  }

  function samePath(left: AgentPath | null | undefined, right: AgentPath | null | undefined): boolean {
    return !!left && !!right && left.length === right.length && left.every((part, index) => part === right[index]);
  }

  function pathLabel(path: AgentPath): string {
    return path.join('/');
  }

  function groupAgentRows(agentRows: readonly SubagentPanelRow[]): ReadonlyMap<string, readonly SubagentPanelRow[]> {
    const paths = new Set(agentRows.map((row) => pathLabel(row.path)));
    const groups = new SvelteMap<string, SubagentPanelRow[]>();
    for (const row of agentRows) {
      const parent = pathLabel(row.path.slice(0, -1));
      const key = paths.has(parent) ? parent : '';
      const siblings = groups.get(key);
      if (siblings) siblings.push(row);
      else groups.set(key, [row]);
    }
    return groups;
  }

  function parentWorkingDirectory(node: SubagentNodeSnapshot): string | undefined {
    const parentPath = node.path.slice(0, -1);
    if (parentPath.length === 0) return rootState?.rootCwd;
    return rootState?.nodes.find((candidate) => samePath(candidate.path, parentPath))?.cwd;
  }

  function hasDistinctWorkingDirectory(node: SubagentNodeSnapshot): boolean {
    return Boolean(node.cwd && node.cwd !== parentWorkingDirectory(node));
  }

  function sameModelReference(left: string, right: string): boolean {
    if (left === right) return true;
    const leftSeparator = left.indexOf('/');
    const rightSeparator = right.indexOf('/');
    return (leftSeparator !== -1 && left.slice(leftSeparator + 1) === right) || (rightSeparator !== -1 && right.slice(rightSeparator + 1) === left);
  }

  function parentModel(path: AgentPath): { model?: string; thinkingLevel?: string } | undefined {
    const parentPath = path.slice(0, -1);
    if (parentPath.length > 0) return rootState?.nodes.find((node) => samePath(node.path, parentPath));
    const model = rootSession?.model;
    return model ? { model: `${model.provider}/${model.id}`, thinkingLevel: rootSession?.thinkingLevel } : undefined;
  }

  function differingModel(row: SubagentPanelRow): string | undefined {
    const model = row.metadata.model;
    const parent = parentModel(row.path)?.model;
    return model && parent && !sameModelReference(model, parent) ? model : undefined;
  }

  function hasDistinctModel(row: SubagentPanelRow): boolean {
    const level = row.metadata.thinkingLevel;
    const parentLevel = parentModel(row.path)?.thinkingLevel;
    return Boolean(differingModel(row) || (level && parentLevel && level !== parentLevel));
  }

  function modelOverrideLabel(row: SubagentPanelRow): string | undefined {
    const model = differingModel(row);
    if (!model) return model;
    const active = sessionRegistry.getSubagentAttachment(rootSessionId, row.path)?.model;
    return active && sameModelReference(`${active.provider}/${active.id}`, model) ? active.name : model;
  }

  function modelLabel(node: Pick<SubagentPanelRow['metadata'], 'model' | 'thinkingLevel'>): string {
    return `${node.model ?? '—'}${node.thinkingLevel ? ` · ${node.thinkingLevel}` : ''}`;
  }

  function costLabel(row: SubagentPanelRow): string {
    const usage = row.metadata.usage;
    if (!usage) return '';
    const cost = 'costUsd' in usage ? usage.costUsd : usage.cost;
    return `$${cost.toFixed(2)}`;
  }

  function contextLabel(row: SubagentPanelRow): string {
    const percent = row.metadata.contextPercent;
    return percent === undefined ? '' : `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
  }

  type ActivityLine = { text: string; error: boolean };

  /** A halted node's failure is its last activity: the slot shows the error. */
  function activityLine(node: Pick<SubagentNodeSnapshot, 'state' | 'activity' | 'lastError'>): ActivityLine | null {
    if (node.lastError && (node.state === 'errored' || node.state === 'dead')) return { text: node.lastError, error: true };
    return node.activity ? { text: node.activity, error: false } : null;
  }

  function inspect(row: SubagentPanelRow): void {
    inspectedPath = row.inspected ? null : row.path;
    actionError = '';
  }

  async function openChat(path: AgentPath): Promise<void> {
    if (!path.length) inspectedPath = null;
    if (onOpenChat) return onOpenChat(path);
    if (!path.length) return openAgentChat(rootSessionId, path);
    busy = true;
    try {
      await openAgentChat(rootSessionId, path);
    } finally {
      busy = false;
    }
  }

  /** A held child stays holdable after it settles, so the user can release what the hold keeps. */
  function canToggleHold(node: Pick<SubagentNodeSnapshot, 'state' | 'held'>): boolean {
    return node.held || (node.state !== 'errored' && node.state !== 'dead');
  }

  function holdLabel(node: Readonly<{ held?: boolean; heldSettlement?: SubagentNodeSnapshot['heldSettlement'] }>): string {
    if (!node.held) return 'Not held';
    return node.heldSettlement ? 'Result held' : 'Holding results';
  }

  function isInterruptible(state: SubagentNodeSnapshot['state']): boolean {
    return state === 'running' || state === 'waiting';
  }

  async function runAction(node: SubagentNodeSnapshot, action: 'hold' | 'interrupt' | 'teardown'): Promise<void> {
    busy = true;
    actionError = '';
    const { path, incarnation } = node;
    try {
      const response =
        action === 'hold'
          ? await sessionRegistry.setSubagentHold(rootSessionId, path, incarnation, !node.held)
          : action === 'interrupt'
            ? await sessionRegistry.stopSubagent(rootSessionId, path, incarnation, node.sessionId)
            : await sessionRegistry.teardownSubagentView(rootSessionId, path, incarnation);
      if (!response.success) actionError = response.error || `${pathLabel(path)} is no longer available.`;
    } catch {
      actionError = `Unable to update ${pathLabel(path)}.`;
    } finally {
      if (action === 'teardown') teardown = null;
      busy = false;
    }
  }
</script>

{#snippet identityMenuItems(key: string, sessionId: string | undefined)}
  <ContextMenu.Portal>
    <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-50 min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
      <ContextMenu.Item
        class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
        onSelect={(event) => void copyIdentity(key, sessionId, event)}
      >
        {#if copiedKey === key}
          <Check class="size-4" />
          Copied session ID
        {:else}
          <Copy class="size-4" />
          Copy session ID
        {/if}
      </ContextMenu.Item>
    </ContextMenu.Content>
  </ContextMenu.Portal>
{/snippet}

{#snippet holdIndicator(label: string)}
  <span role="img" aria-label={label} title={label} class="text-warning inline-flex shrink-0">
    <Inbox class="size-3.5" aria-hidden="true" />
  </span>
{/snippet}

{#snippet activityPreview(line: ActivityLine)}
  <code class="activity-preview" class:is-error={line.error} title={line.text}>{line.text}</code>
{/snippet}

{#snippet subagentRow(row: SubagentPanelRow)}
  {@const current = samePath(row.path, selectedPath)}
  {@const expanded = row.inspected}
  {@const id = identityId(row.path)}
  {@const path = pathLabel(row.path)}
  {@const summaryId = `${paneId}-summary-${encodeURIComponent(path)}`}
  {@const model = expanded ? undefined : mobile ? modelOverrideLabel(row) : hasDistinctModel(row) ? modelLabel(row.metadata) : undefined}
  {@const context = contextLabel(row)}
  {@const cost = costLabel(row)}
  {@const contextTone = getContextTone(row.metadata.contextPercent)}
  {@const activity = activityLine(row.metadata)}
  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] rounded-xl" class:current class:expanded data-node={path}>
    <button
      type="button"
      class="pane-agent-details pane-choice hover:bg-accent/30 flex min-h-11 min-w-0 flex-col items-start justify-center gap-0.5 rounded-l-xl py-2 pr-1 text-left"
      aria-label={`Inspect ${path}`}
      aria-describedby={`${id} ${summaryId}`}
      aria-expanded={expanded}
      aria-controls={expanded ? `${id}-inspector` : undefined}
      onclick={() => inspect(row)}
    >
      <span class="flex max-w-full min-w-0 items-center gap-1">
        <span class="min-w-0"><AgentChip {id} path={row.path} {rootSessionId} name={row.label} /></span>
        <ChevronRight class={['text-primary size-3.5 shrink-0', expanded && 'rotate-90']} aria-hidden="true" />
        {#if current}<Check class="text-primary size-3.5 shrink-0" aria-hidden="true" />{/if}
      </span>
      <span id={summaryId} class="text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs tabular-nums">
        {#if row.metadata.held}{@render holdIndicator(holdLabel(row.metadata))}{/if}
        {#if context}
          <span class="shrink-0" class:text-warning={contextTone !== 'normal'}><span class="sr-only">Context usage: </span>{context}</span>
        {/if}
        {#if cost}<span class="shrink-0"><span class="sr-only">Cost: </span>{cost}</span>{/if}
        {#if model}<span class="min-w-0 [overflow-wrap:anywhere]" title={row.metadata.model}><span class="sr-only">Model override: </span>{model}</span>{/if}
      </span>
    </button>
    <button
      type="button"
      title={current ? `Return to ${path} chat` : `Open ${path} chat`}
      class="pane-choice flex min-h-11 min-w-14 items-center justify-end self-stretch rounded-r-xl px-1.5"
      aria-label={current ? `Return to ${path} chat` : `Open ${path} chat`}
      aria-current={current ? 'page' : undefined}
      disabled={busy}
      onclick={() => void openChat(row.path)}
    >
      <span class="bg-muted text-foreground rounded-md px-2 py-1 text-xs font-medium">Open</span>
    </button>
    {#if activity && !expanded}
      <p class="pane-agent-activity"><span class="sr-only">Last activity: </span>{@render activityPreview(activity)}</p>
    {/if}
    {#if expanded && inspectorNode}
      {@const node = inspectorNode}
      {@const inspectorLine = activityLine(node)}
      <section id={`${id}-inspector`} class="agent-inspector border-sidebar-border/70 mt-2 border-t py-3" aria-label="Selected subagent details">
        <div class="grid grid-cols-2 gap-x-4 gap-y-3">
          <div>
            <span class="metadata-label">Model</span><span>{modelLabel(inspectorNode)}</span>
          </div>
          <div><span class="metadata-label">Turns</span><span>{inspectorNode.usage?.turns ?? '—'}</span></div>
          <div><span class="metadata-label">Hold</span><span class:held-text={inspectorNode.held}>{holdLabel(inspectorNode)}</span></div>
          {#if inspectorNode.waitingFor && inspectorNode.waitingFor.length > 0}
            <div>
              <span class="metadata-label">Waits</span><span>{inspectorNode.waitingFor.map((path) => (path.length === 0 ? 'Root session' : pathLabel(path))).join(' · ')}</span>
            </div>
          {/if}
          {#if hasDistinctWorkingDirectory(inspectorNode)}
            <div class="agent-inspector-wide">
              <span class="metadata-label">Working directory</span><span title={inspectorNode.cwd}>{inspectorNode.cwd}</span>
            </div>
          {/if}
          {#if mobile && context}<div><span class="metadata-label">Context</span><span>{context}</span></div>{/if}
          {#if row.viewOpen}
            <div><span class="metadata-label">View</span><span>open</span></div>
          {/if}
        </div>
        {#if inspectorLine}
          <dl class="agent-inspector-command">
            <dt class="metadata-label">Last activity</dt>
            <dd><code class:is-error={inspectorLine.error} title={inspectorLine.text}>{inspectorLine.text}</code></dd>
          </dl>
        {/if}
        {#if inspectorNode.usage}
          {@const usage = inspectorNode.usage}
          {@const breakdown = usageBreakdownForNode(usage)}
          {@const tokenBreakdown = usageTokensForNode(usage)}
          <div class="agent-inspector-usage" aria-label="Subagent usage">
            {#key pathLabel(inspectorNode.path)}
              <CostBreakdownDetails totalCostUsd={usage.cost} {breakdown} {tokenBreakdown} collapsible />
            {/key}
          </div>
        {/if}
        <div role="group" aria-label="Subagent actions" class="agent-inspector-actions mt-3 flex flex-wrap items-center gap-1.5">
          {#if current}
            <Button
              variant="ghost"
              size="xs"
              class="open-action text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-[4.5rem] max-md:justify-center"
              aria-label="Close child view"
              title="Close child view"
              disabled={busy}
              onclick={() => void sessionRegistry.closeSubagentView(rootSessionId, row.path)}
            >
              <X class="size-3.5" />
              <span class="hidden max-md:inline">Close</span>
            </Button>
          {/if}
          {#if canToggleHold(inspectorNode)}
            <Button
              variant="outline"
              size="xs"
              class={`hold-action mb-1 gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors max-md:min-h-11 ${inspectorNode.held ? 'held' : ''}`}
              aria-pressed={inspectorNode.held}
              aria-label={inspectorNode.held ? `Release ${pathLabel(inspectorNode.path)} results` : `Hold ${pathLabel(inspectorNode.path)} results`}
              title={inspectorNode.held ? 'Release held results to the parent' : 'Hold results from the parent'}
              disabled={busy}
              onclick={() => void runAction(node, 'hold')}
            >
              <Hand class="size-4" />
              <span>{inspectorNode.held ? 'Release' : 'Hold'}</span>
            </Button>
          {/if}
          {#if isInterruptible(inspectorNode.state)}
            <Button
              variant="destructive"
              size="xs"
              class="mb-1 gap-1.5 rounded-lg px-3 py-2 text-sm font-medium transition-colors max-md:min-h-11"
              aria-label={`Interrupt ${pathLabel(inspectorNode.path)}`}
              title="Interrupt agent"
              disabled={busy}
              onclick={() => void runAction(node, 'interrupt')}
            >
              <OctagonX class="size-4" />
              <span>Interrupt</span>
            </Button>
          {/if}
          {#if row.live}
            <Button
              variant="ghost"
              size="icon-sm"
              class="row-teardown text-muted-foreground hover:text-destructive hover:bg-destructive/10 ml-auto max-md:size-11"
              aria-label={`${mobile ? 'Remove' : 'Teardown'} ${path}`}
              title={`${mobile ? 'Remove' : 'Teardown'} ${path}`}
              disabled={busy}
              onclick={() => (teardown = { rootSessionId, node })}
            >
              <Trash2 class="size-4" />
            </Button>
          {/if}
        </div>
      </section>
    {/if}
  </div>
{/snippet}

{#snippet agentTree(parent: string, depth: number)}
  <ul class="agent-tree" class:agent-tree-depth-limit={depth > 4} aria-label={depth === 0 ? 'Subagents' : undefined} role="list">
    {#each agentRowsByParent.get(parent) ?? [] as row (pathLabel(row.path))}
      {@const rowKey = pathLabel(row.path)}
      <li class="agent-branch">
        {#if mobile}
          {@render subagentRow(row)}
        {:else}
          <ContextMenu.Root open={openMenuKey === rowKey} onOpenChange={(open) => setMenuOpen(rowKey, open)}>
            <ContextMenu.Trigger class="block">{@render subagentRow(row)}</ContextMenu.Trigger>
            {@render identityMenuItems(rowKey, sessionRegistry.getSubagentNode(rootSessionId, row.path)?.sessionId)}
          </ContextMenu.Root>
        {/if}
        {#if agentRowsByParent.has(rowKey)}
          {@render agentTree(rowKey, depth + 1)}
        {/if}
      </li>
    {/each}
  </ul>
{/snippet}

<div class="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-3 pt-2 pb-[max(1rem,env(safe-area-inset-bottom))] text-sm">
  <button
    type="button"
    class="pane-choice hover:bg-accent/30 flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-left"
    class:current={viewing && !selectedPath}
    aria-label="Show root session"
    aria-current={viewing && !selectedPath ? 'page' : undefined}
    disabled={busy}
    onclick={() => void openChat([])}
  >
    <MessageSquare class="text-primary size-4 shrink-0" aria-hidden="true" />
    <span class="min-w-0 flex-1">
      <span class="block font-medium [overflow-wrap:anywhere]">{rootLabel}</span>
      <span class="text-muted-foreground block text-xs">{working} working · {rows.length - working} done</span>
    </span>
    {#if viewing && !selectedPath}
      <Check class="text-primary size-4 shrink-0" aria-hidden="true" />
    {:else}
      <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
    {/if}
  </button>
  {#if rows.length}{@render agentTree('', 0)}{/if}
  {#if actionError}
    <div role="alert" class="bg-background text-destructive sticky bottom-0 flex items-center justify-between gap-2 rounded-md border px-2 py-1 text-sm">
      <span class="min-w-0 [overflow-wrap:anywhere]">{actionError}</span>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss" onclick={() => (actionError = '')}><X class="size-4" /></Button>
    </div>
  {/if}
</div>

{#if teardown}
  {@const node = teardown.node}
  {@const label = `${mobile ? 'Remove' : 'Teardown'} ${pathLabel(node.path)}`}
  <Dialog.Root open onOpenChange={(open) => !open && (teardown = null)}>
    <Dialog.Content
      showCloseButton={false}
      class="z-[70] max-md:inset-x-0 max-md:top-auto max-md:bottom-0 max-md:max-w-none max-md:translate-x-0 max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1.5rem,env(safe-area-inset-bottom))]"
      overlayClass="z-[70]"
    >
      <Dialog.Title>{label}?</Dialog.Title>
      <Dialog.Description>This stops the agent and removes it from the live session. The saved chat stays available through Resurrect on its subagent card.</Dialog.Description>
      <div class="flex justify-end gap-3">
        <Button variant="secondary" class="max-md:min-h-12" onclick={() => (teardown = null)}>Cancel</Button>
        <Button variant="destructive" class="max-md:min-h-12" aria-label={label} disabled={busy} onclick={() => void runAction(node, 'teardown')}>
          {mobile ? 'Remove agent' : 'Teardown child'}
        </Button>
      </div>
    </Dialog.Content>
  </Dialog.Root>
{/if}

<style>
  .pane-choice:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .expanded {
    background: var(--accent);
  }
  .current {
    background: color-mix(in oklab, var(--primary) 14%, var(--background));
  }
  .agent-tree {
    --branch-joint: 1.25rem;
    --branch-guide: color-mix(in oklab, var(--border) 65%, var(--foreground));
    padding-inline-start: 1.25rem;
  }
  .agent-branch {
    position: relative;
    min-width: 0;
  }
  .agent-branch::before,
  .agent-branch::after {
    content: '';
    position: absolute;
    pointer-events: none;
    inset-inline-start: -0.625rem;
    background: var(--branch-guide);
  }
  .agent-branch::before {
    inset-block: 0;
    inline-size: 1px;
  }
  .agent-branch:last-child::before {
    inset-block-end: auto;
    block-size: calc(var(--branch-joint) + 1px);
  }
  .agent-branch::after {
    inset-block-start: var(--branch-joint);
    inline-size: 0.625rem;
    block-size: 1px;
  }
  .agent-tree-depth-limit {
    padding-inline-start: 0;
  }
  .agent-tree-depth-limit > .agent-branch::before,
  .agent-tree-depth-limit > .agent-branch::after {
    content: none;
  }
  .pane-agent-details {
    padding-inline-start: 0.25rem;
  }
  .pane-agent-activity {
    grid-column: 1 / -1;
    min-width: 0;
    margin: 0;
    padding: 0 0.25rem 0.375rem;
  }
  :global(.hold-action.held) {
    background: color-mix(in oklch, var(--status-reconnecting) 14%, transparent);
    color: var(--status-reconnecting);
  }
  .agent-inspector .metadata-label + span.held-text {
    color: var(--status-reconnecting);
  }
  .agent-inspector {
    grid-column: 1 / -1;
    min-width: 0;
    margin-inline-start: 0.25rem;
    padding-inline-end: 0.25rem;
  }
  .activity-preview {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    min-width: 0;
    color: var(--muted-foreground);
    font-family: var(--font-mono, monospace);
    font-size: 0.75rem;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .agent-inspector .metadata-label {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.75rem;
  }
  .agent-inspector .metadata-label + span {
    display: block;
    margin-top: 0.15rem;
    font-size: 0.8125rem;
    overflow-wrap: anywhere;
  }
  .agent-inspector-wide {
    grid-column: 1 / -1;
    min-width: 0;
  }
  .agent-inspector-usage {
    min-width: 0;
    margin-top: 0.65rem;
    padding-top: 0.55rem;
    border-top: 1px solid color-mix(in oklch, var(--sidebar-border) 60%, transparent);
  }
  .agent-inspector-command {
    min-width: 0;
    margin: 0.65rem 0 0;
  }
  .agent-inspector-command dd {
    min-width: 0;
    margin: 0.15rem 0 0;
  }
  .agent-inspector-command code {
    display: block;
    min-width: 0;
    padding: 0.4rem 0.5rem;
    border: 1px solid var(--border);
    border-radius: 4px;
    background: var(--surface-sunken);
    color: var(--foreground);
    font-family: var(--font-mono, monospace);
    font-size: 0.75rem;
    line-height: 1.4;
    overflow-wrap: anywhere;
  }
  .activity-preview.is-error,
  .agent-inspector-command code.is-error {
    color: var(--destructive);
  }
</style>
