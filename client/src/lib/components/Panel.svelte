<script lang="ts">
  import { onMount, tick } from 'svelte';
  import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';
  import { panelStore } from '$lib/stores/panel-store.svelte.js';
  import { sessionRegistry, type SubagentViewClosedNotice } from '$lib/stores/session-registry.svelte.js';
  import { projectSubagentPanelRows, type AgentPath, type SubagentPanelState, type SubagentPanelRow, type SubagentTeardownConfirmation } from '$lib/subagent-view-state.js';
  import CardList from './CardList.svelte';
  import AgentChip from './AgentChip.svelte';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import SessionPaneSettings from './SessionPaneSettings.svelte';
  import * as Dialog from '$lib/components/ui/dialog/index.js';
  import { connection } from '$lib/stores/connection.svelte.js';
  import { formatDownloadSize } from '$lib/download-presentation.js';
  import { getContextTone, getSessionDisplayName, getWorkingDirectoryName } from '$lib/session-summary.js';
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
  import { ArrowLeft, ChevronRight, Circle, CircleAlert, Clock3, Download, Inbox, MessageSquare, Play, Terminal } from '@lucide/svelte';

  interface Props {
    onClose?: () => void;
    mobileSession?: boolean;
  }

  let { onClose, mobileSession = false }: Props = $props();
  let detailsOpen = $state(false);
  let mobileBackButton: HTMLButtonElement | undefined = $state();
  let overviewTrigger: HTMLElement | null = null;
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
  const inspectorNode = $derived(inspectedNode ?? (mobileSession ? null : selectedInspectorNode));
  const inspectorViewOpen = $derived(rows.some((row) => row.viewOpen && samePath(row.path, inspectorNode?.path)));
  const openCount = $derived(openChildPaths.length);
  const hasHierarchy = $derived((rootState?.nodes.length ?? 0) > 0);
  const rootLabel = $derived(getSessionDisplayName(rootSession) ?? rootSession?.projectName ?? 'Root session');
  const conversation = $derived(sessionRegistry.viewedConversation);
  const viewedLabel = $derived(selectedPath ? pathLabel(selectedPath) : rootLabel);
  const downloads = $derived(rootSession?.downloads ?? []);
  const inOverview = $derived(!inspectorNode && !detailsOpen);
  const runningCount = $derived(rows.filter(({ metadata }) => metadata.state === 'running').length);
  const heldCount = $derived(rows.filter(({ metadata }) => metadata.held && metadata.heldSettlement).length);
  const workSummary = $derived([runningCount && `${runningCount} running`, heldCount && `${heldCount} held`].filter(Boolean).join(' · '));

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
    if (!model || !rootSessionId) return model;
    const active = sessionRegistry.getSubagentAttachment(rootSessionId, row.path)?.model;
    return active && sameModelReference(`${active.provider}/${active.id}`, model) ? active.name : model;
  }

  function workState(node: Pick<SubagentPanelRow['metadata'], 'state' | 'held' | 'heldSettlement'>) {
    if (node.held && node.heldSettlement) return { label: 'Result held', color: 'text-warning', Icon: Inbox };
    if (node.state === 'running') return { label: 'Running', color: 'text-status-connected', Icon: Play };
    if (node.state === 'waiting') return { label: 'Waiting', color: 'text-status-active', Icon: Clock3 };
    if (node.state === 'errored') return { label: 'Error', color: 'text-destructive', Icon: CircleAlert };
    if (node.state === 'dead') return { label: 'Unavailable', color: 'text-destructive', Icon: CircleAlert };
    return { label: 'Idle', color: 'text-muted-foreground', Icon: Circle };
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

  async function openMobileSubview(target: EventTarget | null, path?: AgentPath): Promise<void> {
    overviewTrigger = target instanceof HTMLElement ? target : null;
    if (path) inspect(path);
    else detailsOpen = true;
    await tick();
    mobileBackButton?.focus();
  }

  async function backFromMobileSubview(): Promise<void> {
    inspectedPath = null;
    detailsOpen = false;
    await tick();
    overviewTrigger?.focus({ preventScroll: true });
    overviewTrigger = null;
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

{#snippet mobileRoot()}
  <button
    type="button"
    class="pane-choice flex min-h-12 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-left"
    class:current={!selectedPath}
    aria-label="Show root session"
    aria-current={!selectedPath ? 'page' : undefined}
    onclick={showRootView}
  >
    <MessageSquare class="text-primary size-4 shrink-0" aria-hidden="true" />
    <span class="min-w-0 flex-1">
      <span class="block font-semibold [overflow-wrap:anywhere]">{rootLabel}</span>
      <span class="text-muted-foreground block text-sm">Root chat{selectedPath ? ' · Open chat' : ''}</span>
    </span>
    {#if selectedPath}
      <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
    {:else}
      <span class="text-primary flex shrink-0 items-center gap-1 text-sm"><Check class="size-4" aria-hidden="true" /> Current chat</span>
    {/if}
  </button>
{/snippet}

{#snippet mobileAgent(row: SubagentPanelRow)}
  {@const current = samePath(row.path, selectedPath)}
  {@const status = workState(row.metadata)}
  {@const path = pathLabel(row.path)}
  {@const model = modelOverrideLabel(row)}
  {@const context = contextLabel(row)}
  {@const cost = costLabel(row)}
  {@const contextTone = getContextTone(row.metadata.contextPercent)}
  <li class="pane-branch relative min-w-0" data-node={path} style={`--indent: ${Math.min(row.depth, 4) * 0.5}rem;`}>
    <div class="pane-agent grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-2 rounded-xl px-2" class:current>
      <div class="pane-node pointer-events-none absolute flex size-4 items-center justify-center {status.color}">
        <status.Icon class="size-4" aria-hidden="true" />
      </div>
      <button
        type="button"
        class="pane-choice flex min-h-12 min-w-0 flex-col items-start justify-center rounded-md px-1 text-left"
        aria-label={current ? `Return to ${path} chat` : `Open ${path} chat`}
        aria-current={current ? 'page' : undefined}
        disabled={busy}
        onclick={() => showView(row.path)}
      >
        <span class="font-semibold [overflow-wrap:anywhere]">{row.label}</span>
        <span class="flex flex-wrap items-center gap-x-1.5 text-sm">
          {#if current}
            <span class="text-primary inline-flex items-center gap-1">Current chat <Check class="size-3.5" aria-hidden="true" /></span>
          {:else}
            <span class="text-primary">Open chat</span>
            <span class="text-muted-foreground" aria-hidden="true">·</span>
          {/if}
          <span class={status.color}>{status.label}</span>
          {#if row.metadata.held && !row.metadata.heldSettlement}<span class="text-warning">· On hold</span>{/if}
        </span>
      </button>
      <button
        type="button"
        class="pane-choice flex min-h-12 min-w-16 items-center justify-end rounded-lg pl-2"
        aria-label={`Inspect ${path}`}
        onclick={(event) => void openMobileSubview(event.currentTarget, row.path)}
      >
        <span class="bg-muted text-foreground rounded-md px-2 py-1 text-xs font-medium">Inspect</span>
      </button>
      {#if context || cost || model}
        <div class="text-muted-foreground col-span-2 flex min-w-0 flex-wrap items-baseline gap-x-4 gap-y-0.5 px-1 pb-2 text-sm tabular-nums">
          {#if context}
            <span class="min-w-7 shrink-0" class:text-warning={contextTone !== 'normal'}><span class="sr-only">Context usage: </span>{context}</span>
          {/if}
          {#if cost}<span class="min-w-10 shrink-0"><span class="sr-only">Cost: </span>{cost}</span>{/if}
          {#if model}<span class="max-w-full min-w-0 [overflow-wrap:anywhere]" title={row.metadata.model}><span class="sr-only">Model override: </span>{model}</span>{/if}
        </div>
      {/if}
    </div>
  </li>
{/snippet}

{#snippet mobileFiles()}
  <section class="pane-section" aria-labelledby="session-pane-files">
    <div class="flex min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
      <h2 id="session-pane-files">Files &amp; panels</h2>
      {#if selectedPath}<p class="text-muted-foreground min-w-0 text-sm [overflow-wrap:anywhere]">From {rootLabel}</p>{/if}
    </div>
    {#each downloads as item (item.id)}
      <!-- One-shot attachment route, not a SPA route. -->
      <!-- eslint-disable-next-line svelte/no-navigation-without-resolve -->
      <a class="pane-choice flex min-h-12 min-w-0 items-center gap-3 rounded-md py-2 text-left" href={item.href}>
        <Download class="text-primary size-4 shrink-0" aria-hidden="true" />
        <span class="min-w-0 flex-1">
          <span class="block font-medium [overflow-wrap:anywhere]">{item.filename}</span>
          <span class="text-muted-foreground text-sm">{formatDownloadSize(item.sizeBytes)}</span>
        </span>
        <span class="text-primary shrink-0 text-sm font-medium">Download</span>
      </a>
    {/each}
    {#if panelStore.cards.length > 0}<CardList cards={panelStore.cards} openInNewTab variant="pane" />{/if}
  </section>
{/snippet}

{#snippet mobileInspector(node: SubagentNodeSnapshot)}
  {@const status = workState(node)}
  {@const activity = activityLine(node)}
  {@const current = samePath(node.path, selectedPath)}
  <div class="mobile-pane-content min-h-0 flex-1 overflow-y-auto">
    <header class="pane-intro">
      <h2>{pathLabel(node.path)}</h2>
      <div class="text-muted-foreground flex flex-wrap justify-between gap-x-3 gap-y-1 text-sm">
        <span class="[overflow-wrap:anywhere]">Subagent of {node.path.length > 1 ? pathLabel(node.path.slice(0, -1)) : rootLabel}</span>
        <span class="inline-flex items-center gap-1.5 {status.color}"><status.Icon class="size-4" aria-hidden="true" />{status.label}</span>
      </div>
    </header>
    <button
      type="button"
      class="pane-choice bg-primary/10 text-primary flex min-h-12 w-full items-center gap-2.5 rounded-lg px-3 text-left font-medium"
      aria-label={current ? `Return to ${pathLabel(node.path)} chat` : `Open ${pathLabel(node.path)} chat`}
      disabled={busy}
      onclick={() => showView(node.path)}
    >
      <MessageSquare class="size-4 shrink-0" aria-hidden="true" />
      <span class="flex-1">{current ? 'Return to chat' : 'Open chat'}</span>
      <ChevronRight class="size-4" aria-hidden="true" />
    </button>
    <section class="pane-section" aria-label="Activity">
      <h2>Activity</h2>
      {#if activity}
        <div class="bg-primary/5 border-primary/70 mt-1 flex min-w-0 items-start gap-2.5 rounded-lg border-l-2 p-3 text-sm">
          <Terminal class="text-primary mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <code class="[overflow-wrap:anywhere]" class:text-destructive={activity.error}>{activity.text}</code>
        </div>
      {/if}
      <dl class="grid min-w-0 grid-cols-2 gap-x-4 gap-y-3 text-sm [overflow-wrap:anywhere]">
        <div>
          <dt class="text-muted-foreground">Model</dt>
          <dd class="font-medium">{modelLabel(node)}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">Turns</dt>
          <dd class="font-medium">{node.usage?.turns ?? '—'}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">Channels</dt>
          <dd class="font-medium">{node.channels?.join(' · ') || '—'}</dd>
        </div>
        {#if node.waitingFor?.length}
          <div>
            <dt class="text-muted-foreground">Waiting for</dt>
            <dd class="font-medium">{node.waitingFor.map((path) => (path.length ? pathLabel(path) : 'Root session')).join(' · ')}</dd>
          </div>
        {/if}
        {#if node.contextFill !== undefined || node.usage}
          <div>
            <dt class="text-muted-foreground">{node.contextFill !== undefined && node.usage ? 'Context & cost' : node.usage ? 'Cost' : 'Context'}</dt>
            <dd class="font-medium tabular-nums">
              {[node.contextFill !== undefined ? `${Math.round(node.contextFill)}%` : null, node.usage ? `$${node.usage.cost.toFixed(2)}` : null].filter(Boolean).join(' · ')}
            </dd>
          </div>
        {/if}
        {#if hasDistinctWorkingDirectory(node)}
          <div class="col-span-full">
            <dt class="text-muted-foreground">Working directory</dt>
            <dd class="font-medium">{node.cwd}</dd>
          </div>
        {/if}
      </dl>
      {#if node.usage}
        <CostBreakdownDetails totalCostUsd={node.usage.cost} breakdown={usageBreakdownForNode(node.usage)} tokenBreakdown={usageTokensForNode(node.usage)} collapsible />
      {/if}
    </section>
    {#if canToggleHold(node)}
      <section class="pane-section pane-delivery" aria-label="Result delivery">
        <div class="min-w-0">
          <h2>{node.heldSettlement ? 'Result held' : node.held ? 'Result delivery on hold' : 'Result delivery'}</h2>
          <p class="text-muted-foreground mt-1 text-sm">
            {node.heldSettlement
              ? 'Release sends the result to the parent.'
              : node.held
                ? 'The result stays here until you release it.'
                : 'Hold keeps the result here until you release it.'}
          </p>
        </div>
        <Button
          variant={node.held ? 'default' : 'secondary'}
          class="min-h-11 shrink-0"
          aria-pressed={node.held}
          aria-label={node.held ? `Release ${pathLabel(node.path)} results` : `Hold ${pathLabel(node.path)} results`}
          disabled={busy}
          onclick={() => void toggleHold(node.path)}>{node.held ? 'Release' : 'Hold'}</Button
        >
      </section>
    {/if}
    {#if isInterruptible(node.state)}
      <button type="button" class="pane-section pane-action pane-choice" disabled={busy} onclick={() => void interruptSubagent(node.path)}>
        <span><strong>Interrupt turn</strong><span class="text-muted-foreground block text-sm">Stop the current turn, not the agent.</span></span>
        <ChevronRight class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>
    {/if}
    {#if node.state !== 'dead' && node.state !== 'errored'}
      <button type="button" class="pane-section pane-action pane-choice" disabled={busy} onclick={() => requestTeardown(node.path)}>
        <span
          ><strong class="text-destructive">Remove {pathLabel(node.path)}…</strong><span class="text-muted-foreground block text-sm">Stops the agent. Keeps the saved chat.</span
          ></span
        >
        <ChevronRight class="text-destructive size-4 shrink-0" aria-hidden="true" />
      </button>
    {/if}
  </div>
{/snippet}

<div
  class={mobileSession
    ? 'session-pane bg-background text-foreground flex min-h-0 w-full flex-1 flex-col overflow-hidden text-base'
    : 'panel-host bg-sidebar text-sidebar-foreground border-sidebar-border flex min-h-0 w-72 max-w-[min(20rem,100%)] flex-1 flex-col overflow-hidden border-l'}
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
  {#if mobileSession}
    <header class="pane-nav grid shrink-0 grid-cols-[1fr_auto_1fr] items-center px-3 pt-[max(env(safe-area-inset-top),0.25rem)]">
      <button
        bind:this={mobileBackButton}
        type="button"
        class="pane-choice text-primary flex min-h-12 w-fit items-center gap-2 rounded-lg px-2 text-sm font-medium"
        aria-label={inOverview ? 'Back to chat' : undefined}
        onclick={() => (inOverview ? onClose?.() : void backFromMobileSubview())}
      >
        <ArrowLeft class="size-5" aria-hidden="true" />{inOverview ? 'Chat' : 'Session'}
      </button>
      <span class="text-sm font-semibold">{detailsOpen ? 'Details' : inspectorNode ? 'Agent' : 'Session'}</span>
    </header>
    <div class={inOverview ? 'mobile-pane-content min-h-0 flex-1 overflow-y-auto' : 'hidden'}>
      <header class="pane-intro">
        <h2>{viewedLabel}</h2>
        <div class="text-muted-foreground flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
          {#if selectedPath}
            <span class="[overflow-wrap:anywhere]">Subagent of {rootLabel}</span>
          {:else}
            <span class="[overflow-wrap:anywhere]"
              >{getWorkingDirectoryName(conversation?.cwd) ?? rootSession?.projectName ?? 'Root session'}{conversation?.gitBranch ? ` / ${conversation.gitBranch}` : ''}</span
            >
          {/if}
          <span class="inline-flex items-center gap-1.5" class:text-status-connected={connection.phase === 'ready'}>
            <span class="size-2 rounded-full bg-current" aria-hidden="true"></span>{connection.phaseLabel}
          </span>
        </div>
      </header>
      <section class="pane-section" aria-labelledby="session-pane-conversations">
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <h2 id="session-pane-conversations">Conversations</h2>
          {#if rows.length > 0}<p class="text-muted-foreground text-sm">{workSummary || `${rows.length} ${rows.length === 1 ? 'subagent' : 'subagents'}`}</p>{/if}
        </div>
        {@render mobileRoot()}
        {#if rows.length > 0}
          <ul class="flex min-w-0 flex-col gap-1" aria-label="Subagents">
            {#each rows as row (pathLabel(row.path))}{@render mobileAgent(row)}{/each}
          </ul>
        {/if}
      </section>
      {#if downloads.length > 0 || panelStore.cards.length > 0}{@render mobileFiles()}{/if}
      <section class="pane-section" aria-label="Run settings"><SessionPaneSettings onExit={() => onClose?.()} /></section>
      <button type="button" class="pane-section pane-action pane-choice font-semibold" onclick={(event) => void openMobileSubview(event.currentTarget)}>
        <span class="min-w-0 [overflow-wrap:anywhere]">{viewedLabel} details</span><ChevronRight class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
      </button>
    </div>
    {#if detailsOpen}
      <div class="mobile-pane-content min-h-0 flex-1 overflow-y-auto">
        <header class="pane-intro">
          <h2>{viewedLabel} details</h2>
          <p class="text-muted-foreground text-sm [overflow-wrap:anywhere]">{selectedPath ? `Subagent of ${rootLabel}` : 'Root session'}</p>
        </header>
        <div class="pane-section"><SessionPaneSettings details onExit={() => onClose?.()} /></div>
      </div>
    {:else if inspectorNode}
      {@render mobileInspector(inspectorNode)}
    {/if}
  {:else}
    <div class="panel-content flex min-h-0 flex-1 flex-col overflow-y-auto p-2">
      <header class="flex items-center gap-2 px-2.5 py-2">
        <div class="min-w-0 flex-1">
          <h2 class="truncate text-sm font-semibold">Panels</h2>
          {#if hasHierarchy}<p class="text-muted-foreground text-xs">{rootState?.nodes.length ?? 0} live</p>{/if}
        </div>
        {#if openCount > 0}<span class="text-muted-foreground text-xs">{openCount} open</span>{/if}
        {#if onClose}
          <Button
            variant="ghost"
            size="icon-sm"
            class="text-muted-foreground hover:text-foreground max-md:size-11"
            aria-label="Close panels"
            title="Close panels"
            onclick={onClose}
          >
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
  {/if}

  {#if notice}
    <div class="border-warning/40 bg-warning/10 m-2 rounded-md border px-2.5 py-2 text-xs" role="status">
      <p><strong>{pathLabel(notice.path)}</strong> is no longer available.</p>
      <Button variant="link" size="xs" class="text-muted-foreground mt-1 h-auto px-0 underline" onclick={dismissNotice}>Dismiss</Button>
    </div>
  {/if}
</div>

{#if mobileSession && teardownConfirmation}
  <Dialog.Root open onOpenChange={(open) => !open && cancelTeardown()}>
    <Dialog.Content
      showCloseButton={false}
      class="inset-x-0 top-auto bottom-0 z-[70] max-h-[90dvh] max-w-none translate-x-0 translate-y-0 rounded-t-2xl rounded-b-none px-6 pt-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] sm:max-w-none"
    >
      <Dialog.Title>Remove {pathLabel(teardownConfirmation.path)}?</Dialog.Title>
      <Dialog.Description>This stops the agent and removes it from the live session. The saved chat stays available through Resurrect on its subagent card.</Dialog.Description>
      <div class="grid grid-cols-2 gap-3">
        <Button variant="secondary" class="min-h-12" onclick={cancelTeardown}>Cancel</Button>
        <Button variant="destructive" class="min-h-12" disabled={busy} onclick={() => void confirmTeardown()}>Remove agent</Button>
      </div>
    </Dialog.Content>
  </Dialog.Root>
{:else if teardownConfirmation}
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
  .session-pane {
    background-image: linear-gradient(to bottom, color-mix(in oklab, var(--primary) 10%, transparent), transparent 10.5rem);
    touch-action: pan-y;
  }
  .mobile-pane-content {
    padding-inline: clamp(1rem, 5.5vw, 1.5rem);
    padding-bottom: max(1rem, env(safe-area-inset-bottom));
    overscroll-behavior: contain;
  }
  .pane-intro {
    padding-block: 1rem 0.875rem;
  }
  .pane-intro h2 {
    font-size: clamp(1.75rem, 8vw, 2.125rem);
    font-weight: 600;
    letter-spacing: -0.035em;
    line-height: 1.14;
    margin-bottom: 0.5rem;
    overflow-wrap: anywhere;
  }
  .pane-section {
    display: flex;
    flex-direction: column;
    gap: 0.5rem;
    border-top: 1px solid var(--border);
    padding-block: 0.875rem;
  }
  .pane-section h2 {
    font-size: 1.125rem;
    font-weight: 600;
    letter-spacing: -0.018em;
  }
  .pane-choice:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .pane-action,
  .pane-delivery {
    flex-direction: row;
    justify-content: space-between;
    gap: 0.75rem;
  }
  .pane-action {
    width: 100%;
    min-height: 3rem;
    align-items: center;
    text-align: start;
  }
  .pane-delivery {
    align-items: start;
  }
  .current {
    background: color-mix(in oklab, var(--primary) 14%, var(--background));
  }
  .pane-agent {
    padding-inline-start: calc(2.375rem + var(--indent));
  }
  .pane-branch::before,
  .pane-branch::after {
    content: '';
    position: absolute;
    pointer-events: none;
    inset-inline-start: 0.9rem;
    background: var(--border);
  }
  .pane-branch::before {
    inset-block: -0.25rem 0;
    width: 1px;
  }
  .pane-branch:last-child::before {
    bottom: calc(100% - 1.5rem);
  }
  .pane-branch::after {
    inset-block-start: 1.5rem;
    width: calc(0.55rem + var(--indent));
    height: 1px;
  }
  .pane-node {
    inset-block-start: 1rem;
    inset-inline-start: calc(1.375rem + var(--indent));
  }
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
