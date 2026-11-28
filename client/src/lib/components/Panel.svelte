<script lang="ts">
  import { onMount } from 'svelte';
  import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';
  import { sessionRegistry, type SubagentViewClosedNotice } from '$lib/stores/session-registry.svelte.js';
  import { projectSubagentPanelRows, type AgentPath, type SubagentPanelState, type SubagentPanelRow, type SubagentTeardownConfirmation } from '$lib/subagent-view-state.js';
  import CardList from './CardList.svelte';
  import AgentChip from './AgentChip.svelte';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import { Button } from '$lib/components/ui/button/index.js';
  import { Input } from '$lib/components/ui/input/index.js';
  import { ContextMenu } from 'bits-ui';
  import { isMobileViewport } from '$lib/mobile-viewport.svelte.js';
  import Bot from '@lucide/svelte/icons/bot';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Hand from '@lucide/svelte/icons/hand';
  import OctagonX from '@lucide/svelte/icons/octagon-x';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';

  interface Props {
    onClose?: () => void;
  }

  let { onClose }: Props = $props();
  let drawerSwipe: { pointerId: number; startX: number; startY: number; dragging: boolean } | null = null;
  let drawerOffset = $state(0);
  let drawerDragging = $state(false);
  let suppressDrawerClick = false;

  function resetDrawerSwipe(): void {
    drawerSwipe = null;
    drawerOffset = 0;
    drawerDragging = false;
  }

  function onDrawerPointerDown(event: PointerEvent): void {
    suppressDrawerClick = false;
    if (!onClose || !panelStore.isDrawer || event.pointerType !== 'touch') return;
    if (drawerSwipe && drawerSwipe.pointerId !== event.pointerId) {
      resetDrawerSwipe();
      return;
    }
    if (!event.isPrimary) return;
    drawerSwipe = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, dragging: false };
  }

  function onDrawerPointerMove(event: PointerEvent): void {
    if (!drawerSwipe || event.pointerId !== drawerSwipe.pointerId) return;
    const dx = event.clientX - drawerSwipe.startX;
    const dy = event.clientY - drawerSwipe.startY;
    if (!drawerSwipe.dragging) {
      if (Math.hypot(dx, dy) < 8) return;
      if (Math.abs(dy) >= Math.abs(dx)) {
        resetDrawerSwipe();
        return;
      }
      drawerSwipe.dragging = true;
      drawerDragging = true;
    }
    drawerOffset = Math.max(0, dx);
  }

  function onDrawerPointerUp(event: PointerEvent): void {
    if (!drawerSwipe || event.pointerId !== drawerSwipe.pointerId) return;
    onDrawerPointerMove(event);
    if (!drawerSwipe) return;
    const close = drawerSwipe.dragging && event.clientX - drawerSwipe.startX >= 80;
    suppressDrawerClick = drawerSwipe.dragging;
    resetDrawerSwipe();
    if (close) onClose?.();
  }

  function onDrawerPointerCancel(event: PointerEvent): void {
    if (drawerSwipe?.pointerId === event.pointerId) resetDrawerSwipe();
  }

  function onDrawerClickCapture(event: MouseEvent): void {
    if (!suppressDrawerClick) return;
    suppressDrawerClick = false;
    if (event.detail === 0) return;
    event.preventDefault();
    event.stopPropagation();
  }

  let inspectedPath = $state<AgentPath | null>(null);
  let collapsedInspectorPath = $state<AgentPath | null>(null);
  let notice = $state<SubagentViewClosedNotice | null>(null);
  let resurrectionNotice = $state<SubagentViewClosedNotice | null>(null);
  let teardownConfirmation = $state<SubagentTeardownConfirmation | null>(null);
  let resurrectOpen = $state(false);
  let resurrectSavedSessionId = $state('');
  let resurrectLocalId = $state('');
  let resurrectTask = $state('');
  let resurrectChannels = $state('');
  let resurrectModel = $state('');
  let resurrectParentPath = $state<AgentPath>([]);
  let busy = $state(false);
  let noticeExpiryTimer: ReturnType<typeof setTimeout> | null = null;

  // Desktop tree rows copy session identity from a right-click menu. A phone
  // long press stays inert: the panel rows carry no menu there.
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

  /** The pi session id behind one child row, when the provider knows it. */
  function subagentSessionId(path: AgentPath): string | undefined {
    return rootState?.nodes.find((node) => samePath(node.path, path))?.sessionId;
  }

  const noticeExpiryMs = 10_000;

  function clearNoticeExpiry(): void {
    if (noticeExpiryTimer === null) return;
    clearTimeout(noticeExpiryTimer);
    noticeExpiryTimer = null;
  }

  function setNotice(value: SubagentViewClosedNotice, autoDismiss: boolean): void {
    clearNoticeExpiry();
    notice = value;
    if (!autoDismiss) return;
    noticeExpiryTimer = setTimeout(() => {
      noticeExpiryTimer = null;
      dismissNotice();
    }, noticeExpiryMs);
  }

  const rootSessionId = $derived(sessionRegistry.viewedSessionId);
  const rootSession = $derived(rootSessionId ? sessionRegistry.sessions[rootSessionId] : null);
  const rootState = $derived(rootSessionId ? sessionRegistry.subagentRoots[rootSessionId] : null);
  const selectedPath = $derived(rootSessionId ? sessionRegistry.getSelectedSubagentPath(rootSessionId) : null);
  const selectedAttachment = $derived(rootSessionId && selectedPath ? sessionRegistry.getSubagentAttachment(rootSessionId, selectedPath) : null);
  const openChildPaths = $derived(
    rootState
      ? Object.values(rootState.attachments)
          .filter((attachment) => !attachment.closed)
          .map((attachment) => attachment.path)
      : [],
  );
  const panelState = $derived<SubagentPanelState>({
    inspectedPath,
    openChildPaths,
    selectedView: selectedPath ? { kind: 'child', path: selectedPath, incarnation: selectedAttachment?.incarnation } : { kind: 'root' },
    panelPresentation: panelStore.presentation,
    panelOpen: panelStore.open,
    notice: notice ? { path: notice.path, reason: notice.reason === 'teardown' ? 'teardown' : 'unavailable' } : null,
    teardownConfirmation,
  });
  const rows = $derived(rootState ? projectSubagentPanelRows({ nodes: rootState.nodes }, panelState) : ([] as readonly SubagentPanelRow[]));
  const inspectedNode = $derived(rootState && inspectedPath ? (rootState.nodes.find((node) => samePath(node.path, inspectedPath)) ?? null) : null);
  const selectedInspectorNode = $derived(
    rootState && selectedPath && !samePath(selectedPath, collapsedInspectorPath) ? (rootState.nodes.find((node) => samePath(node.path, selectedPath)) ?? null) : null,
  );
  const inspectorNode = $derived(inspectedNode ?? selectedInspectorNode);
  const inspectorViewOpen = $derived(rows.some((row) => row.viewOpen && samePath(row.path, inspectorNode?.path)));
  const openCount = $derived(openChildPaths.length);
  const hasHierarchy = $derived((rootState?.nodes.length ?? 0) > 0);

  function samePath(left: AgentPath | null | undefined, right: AgentPath | null | undefined): boolean {
    return !!left && !!right && left.length === right.length && left.every((part, index) => part === right[index]);
  }

  function pathLabel(path: AgentPath): string {
    return path.join('/');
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

  function hasDistinctModel(row: SubagentPanelRow): boolean {
    const parentPath = row.path.slice(0, -1);
    const rootModel = rootSession?.model;
    const parent =
      parentPath.length === 0
        ? rootModel && { model: `${rootModel.provider}/${rootModel.id}`, thinkingLevel: rootSession?.thinkingLevel }
        : rootState?.nodes.find((node) => samePath(node.path, parentPath));
    if (!parent) return false;

    const { model, thinkingLevel } = row.metadata;
    const sameModel = model && parent.model && (parentPath.length === 0 ? model === parent.model || model === rootModel?.id : sameModelReference(model, parent.model));
    return Boolean((model && parent.model && !sameModel) || (thinkingLevel && parent.thinkingLevel && thinkingLevel !== parent.thinkingLevel));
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

  /** A halted node's failure is its last activity: the slot shows the error. */
  function activityLine(node: Pick<SubagentNodeSnapshot, 'state' | 'activity' | 'lastError'>): { text: string; error: boolean } | null {
    if (node.lastError && (node.state === 'errored' || node.state === 'dead')) return { text: node.lastError, error: true };
    return node.activity ? { text: node.activity, error: false } : null;
  }

  function usageTokensForNode(usage: SubagentNodeSnapshot['usage']): PimoteUsageBreakdown['tokens'] {
    return {
      input: usage.input,
      output: usage.output,
      cacheRead: usage.cacheRead,
      cacheWrite: usage.cacheWrite,
      total: usage.input + usage.output + usage.cacheRead + usage.cacheWrite,
    };
  }

  function usageBreakdownForNode(usage: SubagentNodeSnapshot['usage']): PimoteUsageBreakdown | undefined {
    const costs = usage.costBreakdown;
    if (!costs) return undefined;
    return {
      tokens: usageTokensForNode(usage),
      cost: {
        input: costs.input,
        output: costs.output,
        cacheRead: costs.cacheRead,
        cacheWrite: costs.cacheWrite,
      },
    };
  }

  function inspect(path: AgentPath): void {
    if (samePath(path, inspectorNode?.path)) {
      inspectedPath = null;
      collapsedInspectorPath = [...path];
    } else {
      inspectedPath = [...path];
      collapsedInspectorPath = null;
    }
    clearNoticeExpiry();
    notice = null;
  }

  function showRootView(): void {
    const rootId = rootSessionId;
    if (!rootId) return;
    inspectedPath = null;
    collapsedInspectorPath = null;
    sessionRegistry.selectSubagentView(rootId, null);
    if (panelStore.isDrawer) panelStore.closePanel();
  }

  async function openView(path: AgentPath): Promise<void> {
    const rootId = rootSessionId;
    if (!rootId || path.length === 0) return;
    collapsedInspectorPath = null;
    busy = true;
    if (panelStore.isDrawer) panelStore.closePanel();
    try {
      await sessionRegistry.openSubagentView(rootId, path);
    } finally {
      busy = false;
    }
  }

  function showView(path: AgentPath): void {
    const rootId = rootSessionId;
    if (!rootId) return;
    const attachment = sessionRegistry.getSubagentAttachment(rootId, path);
    if (attachment && !attachment.closed) {
      collapsedInspectorPath = null;
      sessionRegistry.selectSubagentView(rootId, path);
      if (panelStore.isDrawer) panelStore.closePanel();
      return;
    }
    void openView(path);
  }

  /** A held child stays holdable after it settles, so the user can release what the hold keeps. */
  function canToggleHold(node: Pick<SubagentNodeSnapshot, 'state' | 'held'>): boolean {
    return node.held || (node.state !== 'errored' && node.state !== 'dead');
  }

  function holdLabel(node: Readonly<{ held?: boolean; heldSettlement?: SubagentNodeSnapshot['heldSettlement'] }>): string {
    if (!node.held) return 'Not held';
    return node.heldSettlement ? `Holding ${node.heldSettlement} result` : 'Holding results';
  }

  async function toggleHold(path: AgentPath): Promise<void> {
    const rootId = rootSessionId;
    const node = rootState?.nodes.find((candidate) => samePath(candidate.path, path));
    if (!rootId || !node || !canToggleHold(node)) return;
    busy = true;
    try {
      const response = await sessionRegistry.setSubagentHold(rootId, node.path, node.incarnation, !node.held);
      if (!response.success) setNotice({ rootSessionId: rootId, path: node.path, reason: 'unavailable' }, true);
    } catch (error) {
      console.error('[Panel] Failed to change subagent hold:', error);
      setNotice({ rootSessionId: rootId, path: node.path, reason: 'unavailable' }, true);
    } finally {
      busy = false;
    }
  }

  function isInterruptible(state: SubagentNodeSnapshot['state']): boolean {
    return state === 'running' || state === 'waiting';
  }

  async function interruptSubagent(path: AgentPath): Promise<void> {
    const rootId = rootSessionId;
    const node = rootState?.nodes.find((candidate) => samePath(candidate.path, path));
    if (!rootId || !node || !isInterruptible(node.state)) return;
    busy = true;
    try {
      const response = await sessionRegistry.stopSubagent(rootId, node.path, node.incarnation, node.sessionId);
      if (!response.success) setNotice({ rootSessionId: rootId, path: node.path, reason: 'unavailable' }, true);
    } catch (error) {
      console.error('[Panel] Failed to interrupt subagent:', error);
      setNotice({ rootSessionId: rootId, path: node.path, reason: 'unavailable' }, true);
    } finally {
      busy = false;
    }
  }

  async function closeChildView(): Promise<void> {
    const rootId = rootSessionId;
    const path = selectedPath;
    if (!rootId || !path) return;
    await sessionRegistry.closeSubagentView(rootId, path);
    sessionRegistry.selectSubagentView(rootId, null);
  }

  function requestTeardown(path: AgentPath): void {
    const rootId = rootSessionId;
    if (!rootId) return;
    const node = sessionRegistry.getSubagentNode(rootId, path);
    if (!node) return;
    teardownConfirmation = { path: [...path], incarnation: node.incarnation };
  }

  async function confirmTeardown(): Promise<void> {
    const rootId = rootSessionId;
    const confirmation = teardownConfirmation;
    if (!rootId || !confirmation?.incarnation) return;
    busy = true;
    try {
      const response = await sessionRegistry.teardownSubagentView(rootId, confirmation.path, confirmation.incarnation);
      if (!response.success) setNotice({ rootSessionId: rootId, path: confirmation.path, reason: 'unavailable' }, true);
      teardownConfirmation = null;
    } finally {
      busy = false;
    }
  }

  function cancelTeardown(): void {
    teardownConfirmation = null;
  }

  function prepareResurrection(closed: SubagentViewClosedNotice): void {
    resurrectionNotice = closed;
    const node = closed.node;
    const saved = closed.resurrection;
    const path = closed.path;
    resurrectSavedSessionId = saved?.savedSessionId ?? node?.sessionId ?? selectedAttachment?.sessionId ?? '';
    resurrectLocalId = path[path.length - 1] ?? '';
    resurrectParentPath = path.slice(0, -1);
    resurrectTask = saved?.task ?? node?.task ?? '';
    resurrectChannels = (saved?.channels ?? node?.channels ?? []).join(', ');
    resurrectModel = saved?.model ?? node?.model ?? '';
    resurrectOpen = true;
  }

  async function resurrect(): Promise<void> {
    const rootId = rootSessionId;
    if (!rootId || !resurrectSavedSessionId.trim() || !resurrectLocalId.trim() || !resurrectTask.trim()) return;
    busy = true;
    try {
      const response = await sessionRegistry.resurrectSubagent({
        rootSessionId: rootId,
        savedSessionId: resurrectSavedSessionId.trim(),
        parentPath: resurrectParentPath,
        localId: resurrectLocalId.trim(),
        task: resurrectTask.trim(),
        channels: resurrectChannels
          .split(',')
          .map((channel) => channel.trim())
          .filter(Boolean),
        ...(resurrectModel.trim() ? { model: resurrectModel.trim() } : {}),
      });
      if (response.success) {
        if (resurrectionNotice) sessionRegistry.clearPendingSubagentResurrection(resurrectionNotice.rootSessionId, resurrectionNotice.path);
        resurrectionNotice = null;
        resurrectOpen = false;
      }
    } finally {
      busy = false;
    }
  }

  function dismissNotice(): void {
    clearNoticeExpiry();
    notice = null;
  }

  function cancelResurrection(): void {
    if (resurrectionNotice) sessionRegistry.clearPendingSubagentResurrection(resurrectionNotice.rootSessionId, resurrectionNotice.path);
    resurrectionNotice = null;
    resurrectOpen = false;
  }

  onMount(() => {
    const pending = rootSessionId ? sessionRegistry.getPendingSubagentResurrection(rootSessionId) : null;
    if (pending) prepareResurrection(pending);
    const unsubscribe = sessionRegistry.onSubagentViewClosed((closed) => {
      if (closed.rootSessionId !== sessionRegistry.viewedSessionId) return;
      teardownConfirmation = null;
      if (closed.reason === 'unavailable') setNotice(closed, true);
    });
    const unsubscribeResurrection = sessionRegistry.onSubagentResurrectionRequested((requested) => {
      if (requested.rootSessionId !== sessionRegistry.viewedSessionId) return;
      teardownConfirmation = null;
      prepareResurrection(requested);
    });
    return () => {
      clearNoticeExpiry();
      unsubscribe();
      unsubscribeResurrection();
    };
  });

  $effect(() => {
    // A selected path can disappear in a topology snapshot before the close
    // event reaches the browser. Return to the root surface in that case.
    const rootId = rootSessionId;
    if (!rootId || !selectedPath || !rootState) return;
    if (!rootState.nodes.some((node) => samePath(node.path, selectedPath))) sessionRegistry.selectSubagentView(rootId, null);
  });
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

{#snippet rootSessionRow()}
  {#if rootSession}
    <section class="border-sidebar-border/70 border-b px-2 pb-2" aria-label="Root session">
      <button
        type="button"
        class="tree-row-select hover:bg-sidebar-accent/60 focus-visible:ring-ring/50 flex w-full min-w-0 items-center gap-2 rounded-md border border-transparent py-1.5 pr-2 text-left outline-none focus-visible:ring-2 max-md:min-h-11 max-md:py-2.5 {!selectedPath
          ? 'border-ring/60 bg-sidebar-accent'
          : ''}"
        style="--tree-indent: 0rem;"
        aria-label="Show root session"
        aria-current={!selectedPath ? 'page' : undefined}
        onclick={showRootView}
      >
        <Bot class="text-muted-foreground size-3.5 shrink-0" />
        <span class="min-w-0 flex-1">
          <strong class="block truncate text-xs">{rootSession.sessionName || rootSession.projectName || 'Main session'}</strong>
          <span class="text-muted-foreground block truncate text-[11px]">{rootSession.isStreaming ? 'Running' : 'Root session'}</span>
        </span>
        <span class="text-muted-foreground rounded-full border px-1.5 py-0.5 text-[10px]">Root</span>
      </button>
    </section>
  {/if}
{/snippet}

{#snippet subagentRow(row: SubagentPanelRow)}
  <div
    class="tree-row hover:bg-sidebar-accent/60 grid min-w-0 items-center gap-x-1 gap-y-0.5 rounded-md border border-transparent py-0.5 pr-1 transition-colors {row.inspected ||
    samePath(inspectorNode?.path, row.path)
      ? 'border-ring/60 bg-sidebar-accent'
      : ''}"
    data-node={pathLabel(row.path)}
    style={`--tree-indent: ${Math.min(row.depth, 8) * 0.75}rem;`}
  >
    <button
      type="button"
      class="tree-row-select focus-visible:ring-ring/50 flex min-w-0 flex-1 items-center gap-2 rounded-md py-1.5 text-left outline-none focus-visible:ring-2 max-md:min-h-11 max-md:py-2.5"
      class:selected={row.inspected || samePath(inspectorNode?.path, row.path)}
      aria-current={row.viewOpen && selectedPath && samePath(selectedPath, row.path) ? 'page' : undefined}
      aria-expanded={samePath(inspectorNode?.path, row.path)}
      aria-label={`Inspect ${pathLabel(row.path)}`}
      onclick={() => inspect(row.path)}
    >
      <span class="flex min-w-0 flex-1 flex-col items-start">
        <AgentChip path={row.path} rootSessionId={rootSessionId ?? ''} name={row.label} persona={row.metadata.persona} personaIcon={row.metadata.personaIcon} />
        {#if !samePath(inspectorNode?.path, row.path) && hasDistinctModel(row)}
          <span class="tree-row-model" title={modelLabel(row.metadata)}>{modelLabel(row.metadata)}</span>
        {/if}
      </span>
    </button>
    <div class="tree-row-meta text-muted-foreground flex shrink-0 items-center gap-1 font-mono text-[10px]">
      {#if row.metadata.held}
        <span class="held-badge" data-held-node={pathLabel(row.path)} title={holdLabel(row.metadata)}
          >{row.metadata.heldSettlement ? `held · ${row.metadata.heldSettlement}` : 'held'}</span
        >
      {/if}
      {#if contextLabel(row)}<span>{contextLabel(row)}</span>{/if}
      {#if costLabel(row)}<span>{costLabel(row)}</span>{/if}
    </div>
    <Button
      variant="ghost"
      size="xs"
      class={`open-action text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-[4.5rem] max-md:justify-center ${row.viewOpen ? 'open bg-sidebar-accent text-foreground' : ''}`}
      data-open-node={pathLabel(row.path)}
      aria-label={row.viewOpen ? `Show ${pathLabel(row.path)} view` : `Open ${pathLabel(row.path)} view`}
      title={row.viewOpen ? 'Show open view' : 'Open child view'}
      disabled={busy}
      onclick={() => showView(row.path)}
    >
      <ExternalLink class="size-3.5 -translate-y-px" />
      <span class="hidden max-md:inline">{row.viewOpen ? 'View' : 'Open'}</span>
    </Button>
    {#if !samePath(inspectorNode?.path, row.path)}
      {@const rowLine = activityLine(row.metadata)}
      {#if rowLine}
        <dl class="tree-row-command">
          <dd><code class:is-error={rowLine.error} title={rowLine.text}>{rowLine.text}</code></dd>
        </dl>
      {/if}
    {/if}
    {#if inspectorNode && samePath(inspectorNode.path, row.path)}
      {@const inspectorLine = activityLine(inspectorNode)}
      <section class="agent-inspector border-sidebar-border/70 border-t pt-3 pb-3" aria-label="Selected subagent details">
        <div class="grid grid-cols-2 gap-x-3 gap-y-2">
          <div>
            <span class="metadata-label">Model</span><span>{modelLabel(inspectorNode)}</span>
          </div>
          <div><span class="metadata-label">Turns</span><span>{inspectorNode.usage?.turns ?? '—'}</span></div>
          <div><span class="metadata-label">Channels</span><span>{inspectorNode.channels?.join(' · ') || '—'}</span></div>
          <div><span class="metadata-label">Hold</span><span class:held-text={inspectorNode.held}>{holdLabel(inspectorNode)}</span></div>
          {#if inspectorNode.waitingFor && inspectorNode.waitingFor.length > 0}
            <div>
              <span class="metadata-label">Waits</span><span>{inspectorNode.waitingFor.map((path) => (path.length === 0 ? 'Root session' : pathLabel(path))).join(' · ')}</span>
            </div>
          {/if}
          {#if hasDistinctWorkingDirectory(inspectorNode)}
            <div class="agent-inspector-wide">
              <span class="metadata-label">Working directory</span><span class="agent-inspector-wrap" title={inspectorNode.cwd}>{inspectorNode.cwd}</span>
            </div>
          {/if}
          {#if inspectorViewOpen}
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
        <div class="agent-inspector-actions mt-3 flex flex-wrap items-center gap-1.5">
          {#if selectedPath && samePath(selectedPath, inspectorNode.path)}
            <Button
              variant="ghost"
              size="xs"
              class="open-action text-muted-foreground hover:text-foreground max-md:min-h-11 max-md:min-w-[4.5rem] max-md:justify-center"
              aria-label="Close child view"
              title="Close child view"
              disabled={busy}
              onclick={() => void closeChildView()}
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
              onclick={() => void toggleHold(inspectorNode!.path)}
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
              onclick={() => void interruptSubagent(inspectorNode!.path)}
            >
              <OctagonX class="size-4" />
              <span>Interrupt</span>
            </Button>
          {/if}
          {#if inspectorNode.state !== 'errored' && inspectorNode.state !== 'dead'}
            <Button
              variant="ghost"
              size="icon-xs"
              class="row-teardown text-muted-foreground hover:text-destructive hover:bg-destructive/10 ml-auto max-md:size-11"
              aria-label={`Teardown ${pathLabel(inspectorNode.path)}`}
              title={`Teardown ${pathLabel(inspectorNode.path)}`}
              disabled={busy}
              onclick={() => requestTeardown(inspectorNode.path)}
            >
              <Trash2 class="size-3" />
            </Button>
          {/if}
        </div>
      </section>
    {/if}
  </div>
{/snippet}

<div
  class="panel-host bg-sidebar text-sidebar-foreground border-sidebar-border flex min-h-0 w-72 max-w-[min(20rem,100%)] flex-1 flex-col overflow-hidden border-l"
  data-panel-host
  data-panel-presentation={panelStore.presentation}
  role="presentation"
  class:drawer-dragging={drawerDragging}
  style:transform={drawerOffset > 0 ? `translateX(${drawerOffset}px)` : undefined}
  onpointerdown={onDrawerPointerDown}
  onpointermove={onDrawerPointerMove}
  onpointerup={onDrawerPointerUp}
  onpointercancel={onDrawerPointerCancel}
  onclickcapture={onDrawerClickCapture}
>
  <div class="panel-content flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
    <header class="flex items-center gap-2 px-2.5 py-2">
      <div class="min-w-0 flex-1">
        <h2 class="truncate text-sm font-semibold">Panels</h2>
        {#if hasHierarchy}<p class="text-muted-foreground text-xs">{rootState?.nodes.length ?? 0} live</p>{/if}
      </div>
      {#if openCount > 0}<span class="text-muted-foreground text-xs">{openCount} open</span>{/if}
      {#if onClose}
        <Button variant="ghost" size="icon-sm" class="text-muted-foreground hover:text-foreground max-md:size-11" aria-label="Close panels" title="Close panels" onclick={onClose}>
          <X class="size-4" />
        </Button>
      {:else}
        <Button
          variant="ghost"
          size="icon-sm"
          class="text-muted-foreground hover:text-foreground max-md:size-11"
          aria-label="Hide panels"
          title="Hide panels"
          onclick={() => (panelStore.isDrawer ? panelStore.closePanel() : panelStore.toggleCollapsed())}
        >
          <X class="size-4" />
        </Button>
      {/if}
    </header>

    {#if rootSession && hasHierarchy}
      {@render rootSessionRow()}
    {/if}

    {#if hasHierarchy}
      <section class="hierarchy-section" aria-label="Subagents">
        <div class="text-muted-foreground px-2 py-2 text-[10px] font-semibold tracking-wider uppercase">Subagents</div>
        <div class="space-y-0.5">
          {#each rows as row (pathLabel(row.path))}
            {@const rowKey = pathLabel(row.path)}
            {#if isMobileViewport()}
              {@render subagentRow(row)}
            {:else}
              <ContextMenu.Root open={openMenuKey === rowKey} onOpenChange={(open) => setMenuOpen(rowKey, open)}>
                <ContextMenu.Trigger class="block">{@render subagentRow(row)}</ContextMenu.Trigger>
                {@render identityMenuItems(rowKey, subagentSessionId(row.path))}
              </ContextMenu.Root>
            {/if}
          {/each}
        </div>
      </section>
    {/if}

    {#if panelStore.cards.length > 0}
      <section class="extension-panels pt-2" aria-label="Other panels">
        <div class="text-muted-foreground px-1 text-[10px] font-semibold tracking-wider uppercase">Other panels</div>
        <CardList cards={panelStore.cards} openInNewTab />
      </section>
    {/if}
  </div>

  {#if notice}
    <div class="border-warning/40 bg-warning/10 m-2 rounded-md border px-2.5 py-2 text-xs" role="status">
      <p><strong>{pathLabel(notice.path)}</strong> is no longer available.</p>
      <Button variant="link" size="xs" class="text-muted-foreground mt-1 h-auto px-0 underline" onclick={dismissNotice}>Dismiss</Button>
    </div>
  {/if}
</div>

{#if teardownConfirmation}
  <div
    class="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
    role="presentation"
    onclick={(event) => event.currentTarget === event.target && cancelTeardown()}
  >
    <div class="bg-background max-h-[90dvh] w-full max-w-sm overflow-y-auto rounded-xl border p-4 shadow-xl" role="alertdialog" aria-modal="true" aria-labelledby="teardown-title">
      <h2 id="teardown-title" class="text-sm font-semibold">Teardown {pathLabel(teardownConfirmation.path)}?</h2>
      <p class="text-muted-foreground mt-2 text-xs leading-relaxed">This stops and removes the child from the live hierarchy. Its session file stays available for resurrection.</p>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="outline" size="sm" class="max-md:min-h-11" onclick={cancelTeardown}>Cancel</Button>
        <Button
          variant="destructive"
          size="sm"
          class="max-md:min-h-11"
          aria-label={`Teardown ${pathLabel(teardownConfirmation.path)}`}
          title={`Teardown ${pathLabel(teardownConfirmation.path)}`}
          disabled={busy}
          onclick={() => void confirmTeardown()}>Teardown child</Button
        >
      </div>
    </div>
  </div>
{/if}

{#if resurrectOpen}
  <div
    class="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
    role="presentation"
    onclick={(event) => event.currentTarget === event.target && cancelResurrection()}
  >
    <div class="bg-background max-h-[90dvh] w-full max-w-md overflow-y-auto rounded-xl border p-4 shadow-xl" role="dialog" aria-modal="true" aria-labelledby="resurrect-title">
      <h2 id="resurrect-title" class="text-sm font-semibold">Resurrect child session</h2>
      <p class="text-muted-foreground mt-1 text-xs">Restore the saved conversation under its parent path.</p>
      <div class="mt-3 grid gap-2">
        <label class="field-label">Saved session ID<Input bind:value={resurrectSavedSessionId} aria-label="Saved session ID" /></label>
        <label class="field-label">Local ID<Input bind:value={resurrectLocalId} aria-label="Local ID" /></label>
        <label class="field-label">Task<textarea class="field-textarea" bind:value={resurrectTask} aria-label="Task"></textarea></label>
        <label class="field-label">Communication channels<Input bind:value={resurrectChannels} aria-label="Communication channels" placeholder="parent, scout" /></label>
        <label class="field-label">Model <span class="text-muted-foreground normal-case">(optional)</span><Input bind:value={resurrectModel} aria-label="Model" /></label>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="outline" size="sm" class="max-md:min-h-11" onclick={cancelResurrection}>Cancel</Button>
        <Button
          size="sm"
          class="max-md:min-h-11"
          disabled={busy || !resurrectSavedSessionId.trim() || !resurrectLocalId.trim() || !resurrectTask.trim()}
          onclick={() => void resurrect()}>Resurrect</Button
        >
      </div>
    </div>
  </div>
{/if}

<style>
  .panel-host {
    container-type: inline-size;
  }
  .tree-row {
    grid-template-columns: minmax(0, 1fr) auto auto;
  }
  .held-badge {
    padding: 0 0.3rem;
    border: 1px solid color-mix(in oklch, var(--status-reconnecting) 45%, transparent);
    border-radius: 9999px;
    background: color-mix(in oklch, var(--status-reconnecting) 12%, transparent);
    color: var(--status-reconnecting);
    white-space: nowrap;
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
    padding-inline-start: calc(0.5rem + var(--tree-indent));
    padding-inline-end: 0.5rem;
  }
  .tree-row-select {
    padding-inline-start: calc(0.5rem + var(--tree-indent));
  }
  .tree-row-model {
    max-width: 100%;
    padding-top: 0.15rem;
    color: var(--muted-foreground);
    font-size: 0.675rem;
    line-height: 1.3;
    overflow-wrap: anywhere;
  }
  .tree-row-command {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    gap: 0;
    min-width: 0;
    margin: 0;
    padding: 0.3rem 0.35rem 0.4rem calc(0.5rem + var(--tree-indent));
    border-bottom: 1px solid color-mix(in oklch, var(--sidebar-border) 60%, transparent);
  }
  .tree-row-command dd {
    min-width: 0;
    margin: 0;
  }
  .tree-row-command code {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 2;
    line-clamp: 2;
    overflow: hidden;
    min-width: 0;
    color: var(--muted-foreground);
    font-family: var(--font-mono, monospace);
    font-size: 0.675rem;
    line-height: 1.35;
    overflow-wrap: anywhere;
  }
  .tree-row-meta {
    line-height: 1.25;
  }
  .agent-inspector .metadata-label,
  .field-label {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.65rem;
    letter-spacing: 0.04em;
    text-transform: uppercase;
  }
  .agent-inspector .metadata-label + span {
    display: block;
    overflow: hidden;
    margin-top: 0.15rem;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.75rem;
  }
  .agent-inspector-wide {
    grid-column: 1 / -1;
    min-width: 0;
  }
  .agent-inspector .metadata-label + span.agent-inspector-wrap {
    overflow: visible;
    text-overflow: clip;
    white-space: normal;
    overflow-wrap: anywhere;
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
  .tree-row-command code.is-error,
  .agent-inspector-command code.is-error {
    color: var(--destructive);
  }
  .field-label :global([data-slot='input']),
  .field-textarea {
    display: block;
    width: 100%;
    margin-top: 0.25rem;
    text-transform: none;
    letter-spacing: normal;
  }
  .field-textarea {
    min-height: 5rem;
    resize: vertical;
    border: 1px solid var(--input);
    border-radius: var(--radius-lg);
    background: transparent;
    color: var(--foreground);
    padding: 0.4rem 0.625rem;
    font-size: 0.875rem;
    line-height: 1.4;
    outline: none;
  }
  .field-textarea:focus-visible {
    border-color: var(--ring);
    box-shadow: 0 0 0 3px color-mix(in oklch, var(--ring) 50%, transparent);
  }
  .panel-host[data-panel-presentation='drawer'] {
    height: 100%;
    padding-block-start: env(safe-area-inset-top);
    padding-block-end: env(safe-area-inset-bottom);
    border-left: 1px solid var(--border);
    box-shadow: -1rem 0 2.5rem color-mix(in oklch, black 40%, transparent);
    touch-action: pan-y pinch-zoom;
    transition: transform 160ms ease-out;
  }
  .panel-host[data-panel-presentation='drawer'] > .panel-content {
    touch-action: pan-y pinch-zoom;
  }
  .panel-host.drawer-dragging {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .panel-host[data-panel-presentation='drawer'] {
      transition: none;
    }
  }
</style>
