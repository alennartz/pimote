<script lang="ts">
  import { onMount } from 'svelte';
  import { SvelteMap } from 'svelte/reactivity';
  import { MODEL_THINKING_LEVELS } from '@earendil-works/pi-ai/providers/model-schema';
  import type { PimoteUsageBreakdown, SubagentNodeSnapshot } from '@pimote/shared';
  import { panelStore } from '#lib/stores/panel-store.svelte.js';
  import type { MobileSessionNavigation } from '#lib/mobile-session-navigation.js';
  import { sessionRegistry, type SubagentViewClosedNotice } from '#lib/stores/session-registry.svelte.js';
  import { projectSubagentPanelRows, type AgentPath, type SubagentPanelState, type SubagentPanelRow, type SubagentTeardownConfirmation } from '#lib/subagent-view-state.js';
  import CardList from './CardList.svelte';
  import BoardPane from './BoardPane.svelte';
  import AgentChip from './AgentChip.svelte';
  import CostBreakdownDetails from './CostBreakdownDetails.svelte';
  import SessionPaneSettings from './SessionPaneSettings.svelte';
  import GitBranchInfo from '#lib/change-history/GitBranchInfo.svelte';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { formatDownloadSize } from '#lib/download-presentation.js';
  import { getContextTone, getSessionDisplayName, getWorkingDirectoryName } from '#lib/session-summary.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { ContextMenu } from 'bits-ui';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import ExternalLink from '@lucide/svelte/icons/external-link';
  import Hand from '@lucide/svelte/icons/hand';
  import OctagonX from '@lucide/svelte/icons/octagon-x';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import X from '@lucide/svelte/icons/x';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import { ArrowLeft, ChevronRight, Download, Inbox, MessageSquare, MessagesSquare, Terminal } from '@lucide/svelte';

  interface Props {
    onClose?: () => void;
    mobileSession?: Pick<MobileSessionNavigation, 'screen' | 'openPage' | 'back'>;
  }

  let { onClose, mobileSession }: Props = $props();
  const paneId = $props.id();
  const detailsOpen = $derived(mobileSession?.screen === 'details');
  let desktopBoardRoot = $state<string | null>(null);
  let pageBackButton: HTMLButtonElement | undefined = $state();
  let boardTrigger: HTMLButtonElement | undefined = $state();
  let detailsTrigger: HTMLButtonElement | undefined = $state();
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
    if (close) {
      if (mobileSession) mobileSession.back();
      else onClose?.();
    }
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
  let resurrectModel = $state('');
  let resurrectThinkingLevel = $state('');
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
  const boards = $derived(rootState?.boards);
  const boardsOpen = $derived(mobileSession ? mobileSession.screen === 'boards' : Boolean(boards?.teams.length && desktopBoardRoot === rootSessionId));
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
  const agentRowsByParent = $derived(groupAgentRows(rows));
  const inspectedNode = $derived(rootState && inspectedPath ? (rootState.nodes.find((node) => samePath(node.path, inspectedPath)) ?? null) : null);
  const selectedInspectorNode = $derived(
    rootState && selectedPath && !samePath(selectedPath, collapsedInspectorPath) ? (rootState.nodes.find((node) => samePath(node.path, selectedPath)) ?? null) : null,
  );
  const inspectorNode = $derived(inspectedNode ?? (mobileSession ? null : selectedInspectorNode));
  const inspectorViewOpen = $derived(rows.some((row) => row.viewOpen && samePath(row.path, inspectorNode?.path)));
  const openCount = $derived(openChildPaths.length);
  const hasHierarchy = $derived((rootState?.nodes.length ?? 0) > 0);
  const rootLabel = $derived(getSessionDisplayName(rootSession) ?? rootSession?.workspaceName ?? 'Root session');
  const conversation = $derived(sessionRegistry.viewedConversation);
  const branchConversation = $derived(selectedPath ? sessionRegistry.viewedSubagentAttachment : rootSession);
  const branchLabel = $derived(gitLabel(branchConversation?.gitBranch, branchConversation?.gitScope));
  const viewedLabel = $derived(selectedPath ? pathLabel(selectedPath) : rootLabel);
  const downloads = $derived(rootSession?.downloads ?? []);
  let previousPage: 'details' | 'boards' | null = null;

  $effect(() => {
    const page = detailsOpen ? 'details' : boardsOpen ? 'boards' : null;
    if (previousPage === page) return;
    if (page) pageBackButton?.focus();
    else (previousPage === 'boards' ? boardTrigger : detailsTrigger)?.focus({ preventScroll: true });
    previousPage = page;
  });

  function openBoards(): void {
    if (mobileSession) mobileSession.openPage('boards');
    else desktopBoardRoot = rootSessionId;
  }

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
    if (!model || !rootSessionId) return model;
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
    return node.heldSettlement ? 'Result held' : 'Holding results';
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

  function splitModelThinking(reference: string): { model: string; level: string } {
    const colon = reference.lastIndexOf(':');
    const suffix = reference.slice(colon + 1);
    return colon > 0 && MODEL_THINKING_LEVELS.some((level) => level === suffix) ? { model: reference.slice(0, colon), level: suffix } : { model: reference, level: '' };
  }

  function prepareResurrection(closed: SubagentViewClosedNotice): void {
    resurrectionNotice = closed;
    const node = closed.node;
    const saved = closed.resurrection;
    const path = closed.path;
    resurrectSavedSessionId = saved?.savedSessionId ?? node?.sessionId ?? selectedAttachment?.sessionId ?? '';
    resurrectLocalId = path[path.length - 1] ?? '';
    resurrectParentPath = path.slice(0, -1);
    resurrectTask = '';
    const { model, level } = splitModelThinking((saved?.model ?? node?.model ?? '').trim());
    resurrectModel = model;
    resurrectThinkingLevel = level;
    resurrectOpen = true;
  }

  async function resurrect(): Promise<void> {
    const rootId = rootSessionId;
    if (!rootId || !resurrectSavedSessionId.trim() || !resurrectLocalId.trim() || !resurrectTask.trim()) return;
    const reference = resurrectModel.trim();
    const model = reference && resurrectThinkingLevel ? `${splitModelThinking(reference).model}:${resurrectThinkingLevel}` : reference;
    busy = true;
    try {
      const response = await sessionRegistry.resurrectSubagent({
        rootSessionId: rootId,
        savedSessionId: resurrectSavedSessionId.trim(),
        parentPath: resurrectParentPath,
        localId: resurrectLocalId.trim(),
        task: resurrectTask.trim(),
        ...(model ? { model } : {}),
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

{#snippet rootSessionRow(label: string)}
  <button
    type="button"
    class="pane-choice hover:bg-accent/30 flex min-h-11 w-full min-w-0 items-center gap-3 rounded-xl px-3 py-2 text-left"
    class:current={!selectedPath}
    aria-label="Show root session"
    aria-current={!selectedPath ? 'page' : undefined}
    onclick={showRootView}
  >
    <MessageSquare class="text-primary size-4 shrink-0" aria-hidden="true" />
    <span class="min-w-0 flex-1">
      <span class="block font-medium [overflow-wrap:anywhere]">{rootLabel}</span>
      <span class="text-muted-foreground block text-xs">{label}</span>
    </span>
    {#if selectedPath}
      <ChevronRight class="text-primary size-4 shrink-0" aria-hidden="true" />
    {:else}
      <span class="text-primary flex shrink-0 items-center gap-1 text-xs"><Check class="size-4" aria-hidden="true" /> {mobileSession ? 'Current chat' : 'Current'}</span>
    {/if}
  </button>
{/snippet}

{#snippet teamBoardsButton()}
  {#if boards?.teams.length}
    <button
      bind:this={boardTrigger}
      type="button"
      aria-label="Team boards"
      aria-describedby={boards.unread ? `${paneId}-board-unread` : undefined}
      class="pane-choice border-border bg-primary/5 hover:bg-primary/10 flex min-h-12 w-full min-w-0 items-center gap-2 rounded-xl border px-3 py-2 text-left"
      onclick={openBoards}
    >
      <MessagesSquare class="text-primary size-4 shrink-0" aria-hidden="true" />
      <span class="min-w-0 flex-1 font-semibold">Team boards</span>
      {#if boards.unread}
        <span id={`${paneId}-board-unread`} class="bg-primary text-primary-foreground rounded-full px-2 py-0.5 text-xs font-medium tabular-nums">{boards.unread} unread</span>
      {:else if boards.teams.length > 1}
        <span class="text-muted-foreground text-xs">{boards.teams.length} teams</span>
      {/if}
      <ChevronRight class="text-muted-foreground size-4 shrink-0" aria-hidden="true" />
    </button>
  {/if}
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
  {@const id = identityId(row.path)}
  {@const model = !samePath(inspectorNode?.path, row.path) && hasDistinctModel(row) ? modelLabel(row.metadata) : ''}
  {@const context = contextLabel(row)}
  {@const cost = costLabel(row)}
  <div
    class="tree-row hover:bg-sidebar-accent/60 grid min-w-0 items-center gap-x-2 rounded-xl border border-transparent py-2 pr-2 transition-colors {row.inspected ||
    samePath(inspectorNode?.path, row.path)
      ? 'border-ring/60 bg-sidebar-accent'
      : ''}"
    data-node={pathLabel(row.path)}
  >
    <button
      type="button"
      class="tree-row-select focus-visible:ring-ring/50 flex min-h-7 min-w-0 flex-col items-start justify-center gap-1 rounded-lg text-left outline-none focus-visible:ring-2"
      class:selected={row.inspected || samePath(inspectorNode?.path, row.path)}
      aria-current={row.viewOpen && selectedPath && samePath(selectedPath, row.path) ? 'page' : undefined}
      aria-expanded={samePath(inspectorNode?.path, row.path)}
      aria-label={`Inspect ${pathLabel(row.path)}`}
      aria-describedby={id}
      onclick={() => inspect(row.path)}
    >
      <AgentChip {id} path={row.path} rootSessionId={rootSessionId ?? ''} name={row.label} />
      {#if model}<span class="text-muted-foreground min-w-0 text-xs [overflow-wrap:anywhere]">{model}</span>{/if}
    </button>
    {#if row.metadata.held || context || cost}
      <div class="tree-row-meta text-muted-foreground flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs tabular-nums">
        {#if row.metadata.held}{@render holdIndicator(holdLabel(row.metadata))}{/if}
        {#if context}<span>{context}</span>{/if}
        {#if cost}<span>{cost}</span>{/if}
      </div>
    {/if}
    <Button
      variant="ghost"
      size="icon-sm"
      class={`tree-row-open open-action text-primary hover:text-foreground ${row.viewOpen ? 'open bg-sidebar-accent' : ''}`}
      data-open-node={pathLabel(row.path)}
      aria-label={row.viewOpen ? `Show ${pathLabel(row.path)} view` : `Open ${pathLabel(row.path)} view`}
      title={row.viewOpen ? 'Show open view' : 'Open child view'}
      disabled={busy}
      onclick={() => showView(row.path)}
    >
      <ExternalLink class="size-3.5" aria-hidden="true" />
    </Button>
    {#if !samePath(inspectorNode?.path, row.path)}
      {@const rowLine = activityLine(row.metadata)}
      {#if rowLine}
        <dl class="tree-row-command">
          <dd>{@render activityPreview(rowLine)}</dd>
        </dl>
      {/if}
    {/if}
    {#if inspectorNode && samePath(inspectorNode.path, row.path)}
      {@const inspectorLine = activityLine(inspectorNode)}
      <section class="agent-inspector border-sidebar-border/70 mt-2 border-t py-3" aria-label="Selected subagent details">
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

{#snippet mobileAgent(row: SubagentPanelRow)}
  {@const current = samePath(row.path, selectedPath)}
  {@const expanded = samePath(row.path, inspectedNode?.path)}
  {@const id = identityId(row.path)}
  {@const path = pathLabel(row.path)}
  {@const summaryId = `${paneId}-summary-${encodeURIComponent(path)}`}
  {@const model = modelOverrideLabel(row)}
  {@const context = contextLabel(row)}
  {@const cost = costLabel(row)}
  {@const contextTone = getContextTone(row.metadata.contextPercent)}
  {@const activity = activityLine(row.metadata)}
  <div class="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] rounded-xl" class:current data-node={path}>
    <button
      type="button"
      class="pane-agent-details pane-choice hover:bg-accent/30 flex min-h-11 min-w-0 flex-col items-start justify-center gap-0.5 rounded-l-xl py-1 pr-1 text-left"
      aria-label={`Inspect ${path}`}
      aria-describedby={`${id} ${summaryId}`}
      aria-expanded={expanded}
      aria-controls={expanded ? `${id}-inspector` : undefined}
      onclick={() => inspect(row.path)}
    >
      <span class="flex max-w-full min-w-0 items-center gap-1">
        <span class="min-w-0"><AgentChip {id} path={row.path} rootSessionId={rootSessionId ?? ''} name={row.label} /></span>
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
      class="pane-choice flex min-h-11 min-w-14 items-center justify-end self-stretch rounded-r-xl px-1.5"
      aria-label={current ? `Return to ${path} chat` : `Open ${path} chat`}
      aria-current={current ? 'page' : undefined}
      disabled={busy}
      onclick={() => showView(row.path)}
    >
      <span class="bg-muted text-foreground rounded-md px-2 py-1 text-xs font-medium">Open</span>
    </button>
    {#if activity && !expanded}
      <p class="pane-agent-activity"><span class="sr-only">Last activity: </span>{@render activityPreview(activity)}</p>
    {/if}
  </div>
  {#if expanded && inspectedNode}
    {@render mobileInspector(inspectedNode, `${id}-inspector`)}
  {/if}
{/snippet}

{#snippet agentTree(parent: string, depth: number)}
  <ul
    class="agent-tree"
    class:mobile-tree={!!mobileSession}
    class:agent-tree-depth-limit={depth > 4}
    aria-label={depth === 0 && mobileSession ? 'Subagents' : undefined}
    role="list"
  >
    {#each agentRowsByParent.get(parent) ?? [] as row (pathLabel(row.path))}
      {@const rowKey = pathLabel(row.path)}
      <li class="agent-branch">
        {#if mobileSession}
          {@render mobileAgent(row)}
        {:else if isMobileViewport()}
          {@render subagentRow(row)}
        {:else}
          <ContextMenu.Root open={openMenuKey === rowKey} onOpenChange={(open) => setMenuOpen(rowKey, open)}>
            <ContextMenu.Trigger class="block">{@render subagentRow(row)}</ContextMenu.Trigger>
            {@render identityMenuItems(rowKey, subagentSessionId(row.path))}
          </ContextMenu.Root>
        {/if}
        {#if agentRowsByParent.has(rowKey)}
          {@render agentTree(rowKey, depth + 1)}
        {/if}
      </li>
    {/each}
  </ul>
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
      <a class="pane-choice flex min-h-11 min-w-0 items-center gap-3 rounded-md py-1 text-left" download href={item.href}>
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

{#snippet mobileInspector(node: SubagentNodeSnapshot, id: string)}
  {@const activity = activityLine(node)}
  {@const canRemove = node.state !== 'dead' && node.state !== 'errored'}
  {@const canInterrupt = isInterruptible(node.state)}
  <div {id} class="min-w-0 px-1">
    <section class="pane-section" aria-label="Activity">
      <h2>Activity</h2>
      {#if activity}
        <div class="bg-primary/5 border-primary/70 flex min-w-0 items-start gap-2.5 rounded-lg border-l-2 px-3 py-2 text-sm">
          <Terminal class="text-primary mt-0.5 size-4 shrink-0" aria-hidden="true" />
          <code class="[overflow-wrap:anywhere]" class:text-destructive={activity.error}>{activity.text}</code>
        </div>
      {/if}
      <dl class="grid min-w-0 grid-cols-2 gap-x-4 gap-y-1.5 text-sm [overflow-wrap:anywhere]">
        <div>
          <dt class="text-muted-foreground">Model</dt>
          <dd class="font-medium">{modelLabel(node)}</dd>
        </div>
        <div>
          <dt class="text-muted-foreground">Turns</dt>
          <dd class="font-medium">{node.usage?.turns ?? '—'}</dd>
        </div>
        {#if node.waitingFor?.length}
          <div>
            <dt class="text-muted-foreground">Waiting for</dt>
            <dd class="font-medium">{node.waitingFor.map((path) => (path.length ? pathLabel(path) : 'Root session')).join(' · ')}</dd>
          </div>
        {/if}
        {#if node.contextFill !== undefined}
          <div>
            <dt class="text-muted-foreground">Context</dt>
            <dd class="font-medium tabular-nums">{Math.round(node.contextFill)}%</dd>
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
    {#if canToggleHold(node) || canInterrupt || canRemove}
      <div class="pane-section pane-actions" role="group" aria-label="Subagent actions">
        {#if canToggleHold(node)}
          <Button
            variant={node.held ? 'default' : 'secondary'}
            class="min-h-11 min-w-11 gap-1.5 px-2.5"
            aria-pressed={node.held}
            aria-label={node.held ? `Release ${pathLabel(node.path)} results` : `Hold ${pathLabel(node.path)} results`}
            disabled={busy}
            onclick={() => void toggleHold(node.path)}
          >
            <Hand class="size-4" aria-hidden="true" />
            {node.held ? 'Release' : 'Hold'}
          </Button>
        {/if}
        {#if canInterrupt}
          <Button
            variant="destructive"
            class="min-h-11 min-w-11 gap-1.5 px-2.5"
            aria-label={`Interrupt ${pathLabel(node.path)}`}
            disabled={busy}
            onclick={() => void interruptSubagent(node.path)}
          >
            <OctagonX class="size-4" aria-hidden="true" /> Interrupt
          </Button>
        {/if}
        {#if canRemove}
          <Button
            variant="outline"
            class="text-destructive hover:text-destructive min-h-11 min-w-11 gap-1.5 px-2.5"
            aria-label={`Remove ${pathLabel(node.path)}`}
            disabled={busy}
            onclick={() => requestTeardown(node.path)}
          >
            <Trash2 class="size-4" aria-hidden="true" /> Remove…
          </Button>
        {/if}
      </div>
    {/if}
  </div>
{/snippet}

<div
  class={mobileSession
    ? 'session-pane bg-background text-foreground flex min-h-0 w-full flex-1 flex-col overflow-hidden text-sm'
    : 'panel-host bg-sidebar text-sidebar-foreground flex min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden text-sm'}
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
        bind:this={pageBackButton}
        type="button"
        class="pane-choice text-primary flex min-h-12 w-fit items-center gap-2 rounded-lg px-2 text-sm font-medium"
        aria-label={detailsOpen || boardsOpen ? 'Back to Session' : 'Back to chat'}
        onclick={() => mobileSession?.back()}
      >
        <ArrowLeft class="size-5" aria-hidden="true" />{detailsOpen || boardsOpen ? 'Session' : 'Chat'}
      </button>
      <span class="text-sm font-medium">{detailsOpen ? 'Details' : boardsOpen ? 'Team boards' : 'Session'}</span>
    </header>
    <div class={detailsOpen || boardsOpen ? 'hidden' : 'mobile-pane-content min-h-0 flex-1 overflow-y-auto'}>
      <header class="pane-intro">
        <h2>{viewedLabel}</h2>
        <div class="text-muted-foreground flex min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 text-sm">
          <div class="flex min-w-0 flex-wrap items-center gap-1">
            {#if selectedPath}
              <span class="[overflow-wrap:anywhere]">Subagent of {rootLabel}</span>
            {:else}
              <span class="[overflow-wrap:anywhere]">{getWorkingDirectoryName(conversation?.cwd, rootSession?.workspace) ?? rootSession?.workspaceName ?? 'Root session'}</span>
            {/if}
            {#if rootSessionId && branchLabel}
              <span aria-hidden="true">/</span>
              <GitBranchInfo sessionId={rootSessionId} childSessionId={selectedPath ? branchConversation?.sessionId : undefined} label={branchLabel} />
            {/if}
          </div>
          <span class="inline-flex items-center gap-1.5" class:text-status-connected={connection.phase === 'ready'}>
            <span class="size-2 rounded-full bg-current" aria-hidden="true"></span>{connection.phaseLabel}
          </span>
        </div>
      </header>
      {#if rootSession?.chat?.participants.length}
        <section class="pane-section" aria-labelledby="session-pane-presence">
          <h2 id="session-pane-presence">In this session</h2>
          <div class="flex flex-wrap gap-1.5">
            {#each rootSession.chat.participants as username (username)}
              <AgentChip leading="user" path={[]} name={username} title={username} />
            {/each}
          </div>
        </section>
      {/if}
      <section class="pane-section" aria-labelledby="session-pane-conversations">
        <div class="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
          <h2 id="session-pane-conversations">Conversations</h2>
          {#if rows.length > 0}<p class="text-muted-foreground text-sm">{rows.length} {rows.length === 1 ? 'subagent' : 'subagents'}</p>{/if}
        </div>
        {@render teamBoardsButton()}
        {@render rootSessionRow('Root chat')}
        {#if rows.length > 0}{@render agentTree('', 0)}{/if}
      </section>
      {#if downloads.length > 0 || panelStore.cards.length > 0}{@render mobileFiles()}{/if}
      <section class="pane-section" aria-label="Run settings"><SessionPaneSettings onExit={() => onClose?.()} /></section>
      <button bind:this={detailsTrigger} type="button" class="pane-section pane-action pane-choice font-medium" onclick={() => mobileSession?.openPage('details')}>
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
    {/if}
  {:else}
    <div class={boardsOpen ? 'hidden' : 'panel-content flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pt-4 pb-5'}>
      <header class="mb-3 flex items-center gap-2">
        <h2 class="min-w-0 flex-1 truncate text-lg font-semibold">Panels</h2>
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

      {#if boards?.teams.length}
        <div class="mb-3">{@render teamBoardsButton()}</div>
      {/if}

      {#if rootSession && hasHierarchy}
        <section class="mb-4" aria-label="Root session">{@render rootSessionRow('Root session')}</section>
      {/if}

      {#if hasHierarchy}
        <section class="desktop-pane-section" aria-label="Subagents">
          <h3 class="mb-2 font-semibold">Subagents</h3>
          {@render agentTree('', 0)}
        </section>
      {/if}

      {#if panelStore.cards.length > 0}
        <section class="desktop-pane-section" aria-label="Other panels">
          <h3 class="mb-2 font-semibold">Other panels</h3>
          <CardList cards={panelStore.cards} openInNewTab />
        </section>
      {/if}
    </div>
  {/if}

  {#if boardsOpen}
    {#if !mobileSession}
      <header class="mx-3 mt-2 flex shrink-0 items-center gap-2">
        <button
          bind:this={pageBackButton}
          type="button"
          class="pane-choice text-primary hover:bg-accent/40 flex min-h-9 items-center gap-1 rounded-md px-1"
          aria-label="Back to panels"
          onclick={() => (desktopBoardRoot = null)}
        >
          <ArrowLeft class="size-4" aria-hidden="true" /> Panels
        </button>
        <h2 class="min-w-0 flex-1 text-center font-semibold">Team boards</h2>
        <Button variant="ghost" size="icon-sm" aria-label="Hide panels" title="Hide panels" onclick={() => (onClose ? onClose() : panelStore.toggleCollapsed())}>
          <X class="size-4" />
        </Button>
      </header>
    {/if}
    {#if boards?.teams.length}
      <BoardPane {boards} />
    {:else}
      <p class="text-muted-foreground px-5 py-8 text-center" role="status">{connection.ready ? 'No team boards in this session.' : 'Connecting…'}</p>
    {/if}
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
          onclick={() => void confirmTeardown()}
        >
          Teardown child
        </Button>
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
        <label class="field-label">Model <span class="text-muted-foreground normal-case">(optional)</span><Input bind:value={resurrectModel} aria-label="Model" /></label>
        <label class="field-label">
          Thinking level
          {#if !resurrectModel.trim()}<span class="text-muted-foreground normal-case">(requires a model ID)</span>{/if}
          <select
            class="field-select border-input bg-background text-foreground focus-visible:border-ring focus-visible:ring-ring/50 h-8 rounded-lg border px-2.5 text-base outline-none focus-visible:ring-3 disabled:opacity-50 md:text-sm"
            aria-label="Thinking level"
            bind:value={resurrectThinkingLevel}
            disabled={!resurrectModel.trim()}
          >
            <option value="">No override</option>
            {#each MODEL_THINKING_LEVELS as level (level)}
              <option value={level}>{level.charAt(0).toUpperCase() + level.slice(1)}</option>
            {/each}
          </select>
        </label>
      </div>
      <div class="mt-4 flex justify-end gap-2">
        <Button variant="outline" size="sm" class="max-md:min-h-11" onclick={cancelResurrection}>Cancel</Button>
        <Button
          size="sm"
          class="max-md:min-h-11"
          disabled={busy || !resurrectSavedSessionId.trim() || !resurrectLocalId.trim() || !resurrectTask.trim()}
          onclick={() => void resurrect()}
        >
          Resurrect
        </Button>
      </div>
    </div>
  </div>
{/if}

<style>
  .session-pane {
    touch-action: pan-y;
  }
  .mobile-pane-content {
    padding-inline: clamp(1rem, 5.5vw, 1.5rem);
    padding-bottom: max(1rem, env(safe-area-inset-bottom));
    overscroll-behavior-y: contain;
  }
  .pane-intro {
    padding-block: 0.625rem;
  }
  .pane-intro h2 {
    font-size: 1.25rem;
    font-weight: 600;
    line-height: 1.4;
    margin-bottom: 0.375rem;
    overflow-wrap: anywhere;
  }
  .pane-section {
    display: flex;
    flex-direction: column;
    gap: 0.375rem;
    border-top: 1px solid var(--border);
    padding-block: 0.625rem;
  }
  .pane-section h2 {
    font-size: 0.875rem;
    font-weight: 600;
  }
  .pane-choice:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }
  .pane-action {
    flex-direction: row;
    justify-content: space-between;
    gap: 0.75rem;
    width: 100%;
    min-height: 2.75rem;
    align-items: center;
    text-align: start;
  }
  .pane-actions {
    flex-direction: row;
    flex-wrap: wrap;
    align-items: center;
    gap: 0.5rem;
  }
  .current {
    background: color-mix(in oklab, var(--primary) 14%, var(--background));
  }
  .agent-tree {
    --branch-joint: 1.4375rem;
    --branch-guide: color-mix(in oklab, var(--sidebar-border) 65%, var(--sidebar-foreground));
    padding-inline-start: 1.25rem;
  }
  .agent-tree.mobile-tree {
    --branch-joint: 1.05rem;
    --branch-guide: color-mix(in oklab, var(--border) 65%, var(--foreground));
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
  .panel-host {
    container-type: inline-size;
  }
  .desktop-pane-section {
    border-top: 1px solid var(--sidebar-border);
    padding-block: 1rem;
  }
  .tree-row {
    --row-inset: 0.25rem;
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-rows: auto auto;
  }
  .tree-row :global(.tree-row-open) {
    grid-column: 2;
    grid-row: 1 / 3;
    align-self: start;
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
    margin-inline-start: var(--row-inset);
    padding-inline-end: 0.25rem;
  }
  .tree-row-select,
  .tree-row-meta {
    grid-column: 1;
    padding-inline-start: var(--row-inset);
  }
  .tree-row-command {
    display: grid;
    grid-column: 1 / -1;
    grid-template-columns: minmax(0, 1fr);
    align-items: start;
    gap: 0;
    min-width: 0;
    margin: 0;
    padding: 0.35rem 0.25rem 0.15rem var(--row-inset);
  }
  .tree-row-command dd {
    min-width: 0;
    margin: 0;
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
  .field-label {
    display: block;
    color: var(--muted-foreground);
    font-size: 0.65rem;
    letter-spacing: 0.04em;
    text-transform: uppercase;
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
  .field-label :global([data-slot='input']),
  .field-select,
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
