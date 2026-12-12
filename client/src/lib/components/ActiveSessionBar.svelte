<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import { listSessionInvitees } from './session-invitees.js';
  import InviteToChatDialog from './InviteToChatDialog.svelte';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';
  import Bot from '@lucide/svelte/icons/bot';
  import Check from '@lucide/svelte/icons/check';
  import Copy from '@lucide/svelte/icons/copy';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import { ContextMenu } from 'bits-ui';
  import { onMount } from 'svelte';
  import { createAttachmentKey } from 'svelte/attachments';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import {
    sessionRegistry,
    switchToSession,
    closeSession,
    removeSessionOptimistically,
    newSessionInWorkspace,
    subagentPathKey,
    type PerSessionState,
    type SubagentAttachmentState,
  } from '#lib/stores/session-registry.svelte.js';
  import type { AgentPath } from '@pimote/shared';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { getExtensionUiQueue } from '#lib/stores/extension-ui-queue.svelte.js';
  import { getSessionPillSwipeHintShown, setSessionPillSwipeHintShown } from '#lib/stores/persistence.js';
  import { getSessionChipLabel, getSessionDisplayName } from '#lib/session-summary.js';
  import { getSessionPillIconColor } from '#lib/session-pill-status.js';
  import {
    SESSION_CHIP_GAP,
    SESSION_CHIP_SLOP,
    autoScrollVelocity,
    chipShift,
    dropSlot,
    flowPasses,
    flowResistance,
    insertLineX,
    isUpwardSessionPillSwipe,
    resolveChipGesture,
    shouldOpenSessionPillActions,
    type ChipBox,
    type ChipGesture,
  } from './session-pill-gesture.js';
  import WorkspaceNatureIcon, { workspaceIconKind } from './WorkspaceNatureIcon.svelte';

  const uiQueue = getExtensionUiQueue();

  let mobileActionsSessionId = $state<string | null>(null);
  let openContextMenuSessionId = $state<string | null>(null);
  let hintSessionId = $state<string | null>(null);
  let invitation = $state<{ sessionId: string; users: string[] } | null>(null);
  let deleteSessionId = $state<string | null>(null);
  let railEl = $state<HTMLDivElement | null>(null);
  let trackEl = $state<HTMLDivElement | null>(null);
  let insertLineEl = $state<HTMLDivElement | null>(null);

  let hintStartTimer: ReturnType<typeof setTimeout> | null = null;
  let hintClearTimer: ReturnType<typeof setTimeout> | null = null;
  let swipeHintShown = getSessionPillSwipeHintShown();

  /** Which chip field the open context menu just copied, for the item's confirmation. */
  let copiedField = $state<{ sessionId: string; field: 'id' | 'file' } | null>(null);
  let copiedFieldTimer: ReturnType<typeof setTimeout> | null = null;

  /** Copy a session identity value from the chip menu. The menu stays open to
   *  show the confirmation, then closes. A failed clipboard write keeps it open. */
  async function copySessionField(sessionId: string, field: 'id' | 'file', value: string | undefined, event: Event): Promise<void> {
    if (!value) return;
    event.preventDefault();
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      return;
    }
    copiedField = { sessionId, field };
    if (copiedFieldTimer) clearTimeout(copiedFieldTimer);
    copiedFieldTimer = setTimeout(() => {
      copiedField = null;
      handleContextMenuOpenChange(sessionId, false);
    }, 900);
  }

  function openMobileActions(sessionId: string) {
    mobileActionsSessionId = sessionId;
  }

  function handleContextMenuOpenChange(sessionId: string, open: boolean) {
    if (open) {
      openContextMenuSessionId = sessionId;
    } else if (openContextMenuSessionId === sessionId) {
      openContextMenuSessionId = null;
    }
  }

  function markSwipeHintSeen() {
    if (swipeHintShown) return;
    swipeHintShown = true;
    setSessionPillSwipeHintShown(true);
  }

  function handlePillClick(sessionId: string) {
    // The click that ends a mouse drag belongs to the drag, not a selection.
    if (suppressChipClick) {
      suppressChipClick = false;
      return;
    }
    if (mobileActionsSessionId === sessionId) {
      mobileActionsSessionId = null;
      return;
    }

    mobileActionsSessionId = null;
    switchToSession(sessionId);
  }

  function sameAgentPath(left: AgentPath | null | undefined, right: AgentPath | null | undefined): boolean {
    return left !== null && left !== undefined && right !== null && right !== undefined && left.length === right.length && left.every((part, index) => part === right[index]);
  }

  /** Select an open child view from its bar lobe. Viewing a child implies the
   *  parent session, so another session's view moves to the root first. */
  function selectChildView(sessionId: string, path: AgentPath) {
    if (suppressChipClick) {
      suppressChipClick = false;
      return;
    }
    mobileActionsSessionId = null;
    if (sessionRegistry.viewedSessionId !== sessionId) switchToSession(sessionId);
    sessionRegistry.selectSubagentView(sessionId, path);
  }

  /** The parent lobe always lands on the root conversation: leaving a child
   *  view shown keeps it open as a lobe, it just stops being the surface. */
  function selectRootView(sessionId: string) {
    if (suppressChipClick) {
      suppressChipClick = false;
      return;
    }
    if (mobileActionsSessionId === sessionId) {
      mobileActionsSessionId = null;
      return;
    }
    mobileActionsSessionId = null;
    sessionRegistry.selectSubagentView(sessionId, null);
    if (sessionRegistry.viewedSessionId !== sessionId) switchToSession(sessionId);
  }

  /** Close one child view from its lobe without touching the session. The
   *  registry clears the selection when the closed view was the shown one. */
  function closeChildLobeView(sessionId: string, path: AgentPath): Promise<boolean> {
    return sessionRegistry.closeSubagentView(sessionId, path);
  }

  /* ---------- chip order ---------- */

  /** A chip lifted by the mouse: it follows the pointer while its neighbours
   *  shift aside, and the row writes one order when it drops. */
  interface ChipDrag {
    chip: HTMLElement;
    id: string;
    index: number;
    startX: number;
    startScroll: number;
    /** Rail extent past the lift position; measured before any transform so a
     *  moved chip cannot widen the scroll area under the drag. */
    maxExtra: number;
    scrollDelta: number;
    velocity: number;
    boxes: ChipBox[];
    gap: number;
    step: number;
    pointerX: number;
    frame: number | null;
  }

  /** The rail gesture in flight: a flow swipe while the tray is open, a mouse
   *  drag with it closed, or a plain press that the browser turns into a
   *  click. */
  interface RailPointer {
    pointerId: number;
    mouse: boolean;
    chip: HTMLElement | null;
    startX: number;
    startY: number;
    moved: boolean;
    mode: ChipGesture;
  }

  let drag: ChipDrag | null = null;
  let pointer: RailPointer | null = null;
  let flowBaseX = 0;
  let flowLeftover = 0;
  let suppressChipClick = false;

  function chipElements(): HTMLElement[] {
    if (!trackEl) return [];
    return [...trackEl.querySelectorAll<HTMLElement>('[data-session-chip]')];
  }

  function chipBoxes(elements: HTMLElement[]): ChipBox[] {
    const origin = trackEl?.getBoundingClientRect().left ?? 0;
    return elements.map((element) => {
      const rect = element.getBoundingClientRect();
      return { left: rect.left - origin, width: rect.width };
    });
  }

  function lift(chip: HTMLElement, startX: number): void {
    const elements = chipElements();
    const index = elements.indexOf(chip);
    if (!railEl || !trackEl || index < 0) return;
    const boxes = chipBoxes(elements);
    const gap = boxes.length > 1 ? Math.max(SESSION_CHIP_GAP, boxes[1].left - (boxes[0].left + boxes[0].width)) : SESSION_CHIP_GAP;
    drag = {
      chip,
      id: chip.dataset.sessionChip ?? '',
      index,
      startX,
      startScroll: railEl.scrollLeft,
      maxExtra: Math.max(0, railEl.scrollWidth - railEl.clientWidth - railEl.scrollLeft),
      scrollDelta: 0,
      velocity: 0,
      boxes,
      gap,
      step: boxes[index].width + gap,
      pointerX: startX,
      frame: null,
    };
    chip.classList.add('session-chip-dragging');
    updateDrag(startX);
    startDragLoop();
  }

  function updateDrag(clientX: number): void {
    const active = drag;
    if (!active || !railEl || !trackEl) return;
    active.pointerX = clientX;
    const offset = clientX - active.startX + active.scrollDelta;
    trackEl.style.transform = active.scrollDelta ? `translateX(${-active.scrollDelta}px)` : '';
    active.chip.style.transform = `translateX(${offset}px) scale(1.06)`;
    const slot = dropSlot(active.boxes, active.index, offset);
    chipElements().forEach((element, index) => {
      if (index === active.index) return;
      const shift = chipShift(index, active.index, slot, active.step);
      element.style.transform = shift ? `translateX(${shift}px)` : '';
    });
    if (insertLineEl) {
      insertLineEl.style.left = `${insertLineX(active.boxes, active.index, slot, active.gap)}px`;
      insertLineEl.hidden = false;
    }
    const box = railEl.getBoundingClientRect();
    active.velocity = autoScrollVelocity(clientX, box.left, box.right);
  }

  function startDragLoop(): void {
    if (!drag || drag.frame !== null) return;
    const step = () => {
      if (!drag) return;
      if (drag.velocity && railEl) {
        const next = Math.min(drag.maxExtra, Math.max(-drag.startScroll, drag.scrollDelta + drag.velocity));
        if (next !== drag.scrollDelta) {
          drag.scrollDelta = next;
          updateDrag(drag.pointerX);
        }
      }
      drag.frame = requestAnimationFrame(step);
    };
    drag.frame = requestAnimationFrame(step);
  }

  function clearDragVisuals(): void {
    for (const element of chipElements()) {
      element.style.transform = '';
      element.classList.remove('session-chip-dragging');
    }
    if (trackEl) trackEl.style.transform = '';
    if (insertLineEl) insertLineEl.hidden = true;
  }

  /** Put a dragged chip back where it was — the gesture was refused or taken. */
  function cancelDrag(): void {
    if (!drag) return;
    if (drag.frame !== null) cancelAnimationFrame(drag.frame);
    clearDragVisuals();
    if (railEl) railEl.scrollLeft = drag.startScroll;
    drag = null;
  }

  function dropDrag(): boolean {
    if (!drag) return false;
    const { id, startScroll, scrollDelta, frame } = drag;
    if (frame !== null) cancelAnimationFrame(frame);
    // The drop slot was measured while the order stood still; the dragged
    // chip's current position is the order's own.
    const fromIndex = sessionRegistry.activeSessions.findIndex((session) => session.sessionId === id);
    const target = drag.boxes.length > 0 ? dropSlot(drag.boxes, drag.index, drag.pointerX - drag.startX + drag.scrollDelta) : fromIndex;
    clearDragVisuals();
    drag = null;
    if (railEl) railEl.scrollLeft = startScroll + scrollDelta;
    if (fromIndex < 0 || fromIndex === target) return false;
    suppressChipClick = true;
    if (sessionRegistry.moveSession(fromIndex, target)) sessionRegistry.pushSessionOrder();
    return true;
  }

  /**
   * The flow row. While the tray is open the tray's chip is pinned at the rail
   * centre and the rest sit around it in a projected order the swipe advances.
   *
   * Geometry is measured once, when the flow is established: the order is
   * projected locally and the registry moves only when the swipe ends, so a
   * pass never re-measures a row that is mid-glide and never re-renders the
   * chip list under the finger. That is what keeps the swipe smooth.
   */
  interface FlowState {
    /** Chip ids in the order the row currently shows. */
    ids: string[];
    /** Chip widths measured when the flow was established. */
    widths: Record<string, number>;
    heights: Record<string, number>;
    /** Where the pinned chip started, for the one registry move on release. */
    fromIndex: number;
    /** At least one pass happened this gesture. */
    moved: boolean;
  }

  let flowState: FlowState | null = null;

  function establishFlow(ids: string[], anchorId: string): FlowState {
    const widths: Record<string, number> = Object.create(null);
    const heights: Record<string, number> = Object.create(null);
    for (const element of chipElements()) {
      const id = element.dataset.sessionChip ?? '';
      const rect = element.getBoundingClientRect();
      widths[id] = rect.width || 80;
      heights[id] = rect.height || 24;
    }
    return { ids: [...ids], widths, heights, fromIndex: Math.max(0, ids.indexOf(anchorId)), moved: false };
  }

  /** Pin the tray's chip at the rail centre and lay the others out around it. */
  function layoutFlow(): void {
    const anchorId = mobileActionsSessionId;
    if (!flowState || !railEl || !trackEl || !anchorId) return;
    const index = flowState.ids.indexOf(anchorId);
    if (index < 0) return;
    const widthOf = (id: string) => flowState?.widths[id] ?? 80;
    const elements = chipElements();
    const rowHeight = Math.max(...flowState.ids.map((id) => flowState?.heights[id] ?? 24), 0);
    const anchorX = Math.max(2, Math.round((railEl.clientWidth - widthOf(anchorId)) / 2));
    const positions: Record<string, number> = Object.create(null);
    positions[anchorId] = anchorX;
    let x = anchorX - SESSION_CHIP_GAP;
    for (let i = index - 1; i >= 0; i--) {
      const id = flowState.ids[i];
      x -= widthOf(id);
      positions[id] = x;
      x -= SESSION_CHIP_GAP;
    }
    x = anchorX + widthOf(anchorId) + SESSION_CHIP_GAP;
    for (let i = index + 1; i < flowState.ids.length; i++) {
      const id = flowState.ids[i];
      positions[id] = x;
      x += widthOf(id) + SESSION_CHIP_GAP;
    }
    trackEl.style.height = `${rowHeight}px`;
    for (const element of elements) {
      const id = element.dataset.sessionChip ?? '';
      const left = positions[id] as number | undefined;
      if (left === undefined) {
        // A chip that arrived after the flow was established has no slot yet.
        element.classList.remove('session-chip-flow');
        element.style.left = '';
        element.style.top = '';
        element.style.transform = '';
        continue;
      }
      element.classList.add('session-chip-flow');
      element.style.left = `${left}px`;
      element.style.top = `${Math.max(0, (rowHeight - (flowState.heights[id] ?? rowHeight)) / 2)}px`;
      element.style.zIndex = id === anchorId ? '4' : '1';
      // The trailing movement between two passes rides on top of the slots, so
      // the row follows the finger as closely as it snaps to them.
      element.style.transform = id === anchorId || !flowLeftover ? '' : `translateX(${flowLeftover}px)`;
    }
  }

  function clearFlowLayout(): void {
    flowState = null;
    for (const element of chipElements()) {
      element.classList.remove('session-chip-flow');
      element.style.left = '';
      element.style.top = '';
      element.style.zIndex = '';
      element.style.transform = '';
    }
    if (trackEl) trackEl.style.height = '';
  }

  function stepFlow(clientX: number): void {
    const anchorId = mobileActionsSessionId;
    if (!flowState || !anchorId) return;
    const index = flowState.ids.indexOf(anchorId);
    if (index < 0) return;
    const step = flowPasses({
      index,
      count: flowState.ids.length,
      deltaX: clientX - flowBaseX,
      widthAt: (position) => flowState?.widths[flowState.ids[position] ?? ''] ?? 80,
    });
    flowBaseX = clientX - step.leftover;
    if (step.passes > 0 && step.index !== index) {
      flowState.moved = true;
      flowState.ids.splice(index, 1);
      flowState.ids.splice(step.index, 0, anchorId);
    }
    const direction = step.leftover < 0 ? 1 : -1;
    const target = flowState.ids.indexOf(anchorId);
    const blocked = target + direction < 0 || target + direction >= flowState.ids.length;
    flowLeftover = blocked ? flowResistance(step.leftover) : step.leftover;
    layoutFlow();
  }

  function endFlow(): void {
    flowLeftover = 0;
    const anchorId = mobileActionsSessionId;
    const state = flowState;
    if (!state || !anchorId) return;
    const finalIndex = state.ids.indexOf(anchorId);
    const moved = state.moved && finalIndex !== state.fromIndex;
    state.moved = false;
    layoutFlow();
    if (!moved) return;
    // One registry move for the whole gesture, then one whole-order write.
    sessionRegistry.moveSession(state.fromIndex, finalIndex);
    state.fromIndex = finalIndex;
    sessionRegistry.pushSessionOrder();
  }

  /**
   * The rail owns three gestures and nothing else. A mouse drag on a chip with
   * the tray closed reorders the row. A sideways swipe with the tray open flows
   * the row around the pinned chip. An upward swipe on a chip opens that chip's
   * tray. A press that travels nowhere is left to the browser, so the chip's own
   * click handler selects — the same click path the bar always had. Touch never
   * drags: its sideways movement with the tray closed is native rail scrolling.
   */
  const railGesture = createAttachmentKey();

  function railPointerGesture(node: HTMLDivElement): () => void {
    const onDown = (event: PointerEvent) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      const target = event.target;
      const chip = target instanceof Element ? target.closest<HTMLElement>('[data-session-chip]') : null;
      suppressChipClick = false;
      pointer = {
        pointerId: event.pointerId,
        mouse: event.pointerType === 'mouse',
        chip,
        startX: event.clientX,
        startY: event.clientY,
        moved: false,
        mode: 'none',
      };
    };

    const onMove = (event: PointerEvent) => {
      if (drag) {
        updateDrag(event.clientX);
        return;
      }
      if (!pointer || event.pointerId !== pointer.pointerId) return;
      const deltaX = event.clientX - pointer.startX;
      const deltaY = event.clientY - pointer.startY;
      if (!pointer.moved) {
        if (Math.hypot(deltaX, deltaY) <= SESSION_CHIP_SLOP) return;
        pointer.moved = true;
        // A mouse needs no hold: moving it with a chip under the cursor lifts
        // that chip for a reorder.
        if (pointer.mouse && pointer.chip && !mobileActionsSessionId) {
          // The drag takes the pointer here, not on the press: capture retargets
          // the press's click to the chip, so capturing every press steals the
          // click from the chip's own controls.
          try {
            pointer.chip.setPointerCapture(event.pointerId);
          } catch {
            // Synthetic pointers cannot be captured.
          }
          lift(pointer.chip, pointer.startX);
          updateDrag(event.clientX);
          return;
        }
        pointer.mode = resolveChipGesture({ trayOpen: !!mobileActionsSessionId, moved: true, deltaX, deltaY });
        if (pointer.mode === 'flow') {
          flowBaseX = pointer.startX + Math.sign(deltaX) * SESSION_CHIP_SLOP;
          flowLeftover = 0;
          if (flowState) flowState.moved = false;
        }
      }
      if (pointer.mode === 'flow') stepFlow(event.clientX);
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!event.cancelable || event.touches.length !== 1 || !pointer?.chip || pointer.mode === 'flow') return;
      const { clientX, clientY } = event.touches[0];
      const deltaX = clientX - pointer.startX;
      const deltaY = clientY - pointer.startY;
      // Chromium can start a fling even when touch-action blocks the scroll.
      // Cancel the upward move so the fling cannot consume the next tap.
      if (Math.hypot(deltaX, deltaY) > SESSION_CHIP_SLOP && isUpwardSessionPillSwipe(deltaX, deltaY)) event.preventDefault();
    };

    const onUp = (event: PointerEvent) => {
      const active = pointer;
      pointer = null;
      if (!active || event.pointerId !== active.pointerId) {
        cancelDrag();
        return;
      }
      if (drag) {
        dropDrag();
        return;
      }
      if (active.mode === 'flow') {
        endFlow();
        return;
      }
      const chipId = active.chip?.dataset.sessionChip;
      if (!chipId) return;
      if (shouldOpenSessionPillActions(event.clientX - active.startX, event.clientY - active.startY)) {
        markSwipeHintSeen();
        openMobileActions(chipId);
      }
    };

    const onCancel = () => {
      if (drag) cancelDrag();
      else if (pointer?.mode === 'flow') endFlow();
      pointer = null;
    };

    node.addEventListener('pointerdown', onDown);
    node.addEventListener('pointermove', onMove);
    node.addEventListener('pointerup', onUp);
    node.addEventListener('pointercancel', onCancel);
    node.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      node.removeEventListener('pointerdown', onDown);
      node.removeEventListener('pointermove', onMove);
      node.removeEventListener('pointerup', onUp);
      node.removeEventListener('pointercancel', onCancel);
      node.removeEventListener('touchmove', onTouchMove);
    };
  }

  // The context menu ends the gesture: a drag must not outlive the menu that
  // took the pointer.
  $effect(() => {
    if (!openContextMenuSessionId) return;
    cancelDrag();
  });

  // The tray decides: with it open the tray's chip pins at the rail centre and
  // the row flows around it; with it closed the rail is one flat scrolling row
  // that a mouse drag can reorder.
  $effect(() => {
    const trayId = mobileActionsSessionId;
    const ids = sessionRegistry.activeSessions.map((session) => session.sessionId);
    if (!railEl || !trackEl) return;
    if (!trayId || !ids.includes(trayId)) {
      clearFlowLayout();
      return;
    }
    // Establish once per tray opening: re-measuring a gliding row under the
    // finger is what made the swipe stutter.
    const established = flowState !== null && ids.every((id) => flowState!.ids.includes(id));
    if (!established) flowState = establishFlow(ids, trayId);
    else if (!flowState!.moved) flowState!.ids = [...ids];
    layoutFlow();
  });

  function archiveAndCloseSession(sessionId: string) {
    const session = sessionRegistry.sessions[sessionId];
    if (!session) return;
    mobileActionsSessionId = null;
    // Remove the chip before the archive request settles. The server still
    // archives the persisted session and closes its runtime asynchronously.
    if (!removeSessionOptimistically(sessionId)) return;

    void connection
      .send({
        type: 'archive_session',
        workspacePath: session.workspacePath,
        sessionIds: [sessionId],
        archived: true,
      })
      .then((response) => {
        if (!response.success) console.error('Failed to archive session:', response.error);
      })
      .catch((e) => {
        console.error('Failed to archive session:', e);
      });
  }

  function closeFromTray(sessionId: string) {
    mobileActionsSessionId = null;
    closeSession(sessionId);
  }

  async function deleteActiveSession(sessionId: string) {
    const session = sessionRegistry.sessions[sessionId];
    deleteSessionId = null;
    if (!session) return;

    try {
      closeSession(sessionId);
      await connection.send({
        type: 'delete_session',
        workspacePath: session.workspacePath,
        sessionId,
      });
    } catch (e) {
      console.error('Failed to delete session:', e);
    }
  }

  onMount(() => {
    const handleOutsidePointerDown = (e: PointerEvent) => {
      if (!mobileActionsSessionId) return;
      const target = e.target;
      if (target instanceof Element && target.closest('.session-pill-bar-root')) return;
      mobileActionsSessionId = null;
    };

    window.addEventListener('pointerdown', handleOutsidePointerDown);

    return () => {
      window.removeEventListener('pointerdown', handleOutsidePointerDown);
      if (hintStartTimer) clearTimeout(hintStartTimer);
      if (hintClearTimer) clearTimeout(hintClearTimer);
    };
  });

  $effect(() => {
    if (swipeHintShown) return;
    if (sessionRegistry.activeSessions.length === 0) return;
    if (typeof window === 'undefined') return;
    if (!window.matchMedia('(max-width: 767px)').matches) return;

    const targetSessionId = sessionRegistry.viewedSessionId ?? sessionRegistry.activeSessions[0]?.sessionId;
    if (!targetSessionId) return;

    if (hintStartTimer) clearTimeout(hintStartTimer);
    if (hintClearTimer) clearTimeout(hintClearTimer);

    hintStartTimer = setTimeout(() => {
      hintSessionId = targetSessionId;
      hintClearTimer = setTimeout(() => {
        hintSessionId = null;
      }, 900);
    }, 900);
  });
</script>

{#snippet sessionChip(session: PerSessionState, isViewed: boolean, hasPendingUi: boolean, chipLabel: string)}
  <button
    class="group/chip {isViewed
      ? 'bg-primary text-primary-foreground'
      : 'bg-secondary text-secondary-foreground hover:bg-secondary/80'} flex shrink-0 items-center gap-1.5 rounded-full py-1 pr-3 pl-1 text-xs font-medium transition-colors select-none {hintSessionId ===
    session.sessionId
      ? 'session-pill-swipe-hint'
      : ''}"
    style="touch-action: pan-x;"
    data-session-chip={session.sessionId}
    onclick={() => handlePillClick(session.sessionId)}
    onauxclick={(e) => {
      if (e.button === 1) {
        e.preventDefault();
        closeSession(session.sessionId);
      }
    }}
    title={getSessionDisplayName(session) ?? session.workspaceName}
  >
    <!-- Workspace glyph as the state indicator, colored like the old
         status dot. The session points at its workspace object; the
         glyph follows the workspace's nature. 18px with -my-0.5 keeps
         the chip at 24px; pl-1 nestles the glyph into the cap
         curve. -->
    <span class="relative -my-0.5 flex size-4.5 shrink-0">
      {#if session.status === 'working' && !hasPendingUi}
        <span
          class="{isViewed
            ? 'bg-status-streaming-on-primary/60'
            : 'bg-status-streaming/60'} absolute top-1/2 left-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full"
        ></span>
      {/if}
      <WorkspaceNatureIcon
        kind={workspaceIconKind(session.workspace ?? { nature: 'code', shortcutCount: 0 })}
        class="relative size-4.5 {getSessionPillIconColor(session, hasPendingUi, isViewed)}"
        strokeWidth={2.75}
      />
    </span>
    <span class="max-w-[80px] truncate">{chipLabel}</span>
    <span
      class="{isViewed
        ? 'text-primary-foreground/50 hover:bg-primary-foreground/20 hover:text-primary-foreground'
        : 'text-secondary-foreground/50 hover:bg-secondary-foreground/20 hover:text-secondary-foreground'} -mr-1 ml-0.5 hidden items-center justify-center rounded-full p-0.5 transition-colors md:flex md:opacity-0 md:group-hover/chip:opacity-100"
      role="button"
      tabindex="-1"
      title="Close session"
      onclick={(e) => {
        e.stopPropagation();
        closeSession(session.sessionId);
      }}
      onkeydown={(e) => {
        if (e.key === 'Enter') {
          e.stopPropagation();
          closeSession(session.sessionId);
        }
      }}
    >
      <X class="size-3" />
    </span>
  </button>
{/snippet}

{#snippet viewGroupChip(
  session: PerSessionState,
  isViewed: boolean,
  hasPendingUi: boolean,
  chipLabel: string,
  openViews: readonly SubagentAttachmentState[],
  selectedChildPath: AgentPath | null,
)}
  <div
    class="lobe-group"
    style="touch-action: pan-x;"
    data-session-chip={session.sessionId}
    role="group"
    aria-label={`${getSessionDisplayName(session) ?? session.workspaceName}: session with ${openViews.length} open subagent ${openViews.length === 1 ? 'view' : 'views'}`}
  >
    <button
      class="lobe root group/lobe {isViewed && !selectedChildPath ? 'viewed' : ''}"
      onclick={() => selectRootView(session.sessionId)}
      onauxclick={(e) => {
        if (e.button === 1) {
          e.preventDefault();
          closeSession(session.sessionId);
        }
      }}
      title={getSessionDisplayName(session) ?? session.workspaceName}
    >
      <span class="relative -my-0.5 flex size-4.5 shrink-0">
        {#if session.status === 'working' && !hasPendingUi}
          <span
            class="{isViewed && !selectedChildPath
              ? 'bg-status-streaming-on-primary/60'
              : 'bg-status-streaming/60'} absolute top-1/2 left-1/2 size-2.5 -translate-x-1/2 -translate-y-1/2 animate-ping rounded-full"
          ></span>
        {/if}
        <WorkspaceNatureIcon
          kind={workspaceIconKind(session.workspace ?? { nature: 'code', shortcutCount: 0 })}
          class="relative size-4.5 {getSessionPillIconColor(session, hasPendingUi, isViewed && !selectedChildPath)}"
          strokeWidth={2.75}
        />
      </span>
      <span class="max-w-[80px] truncate">{chipLabel}</span>
      <span
        class="{isViewed
          ? 'text-primary-foreground/50 hover:bg-primary-foreground/20 hover:text-primary-foreground'
          : 'text-secondary-foreground/50 hover:bg-secondary-foreground/20 hover:text-secondary-foreground'} ml-0.5 hidden items-center justify-center rounded-full p-0.5 transition-colors md:flex md:opacity-0 md:group-hover/lobe:opacity-100"
        role="button"
        tabindex="-1"
        title="Close session"
        onclick={(e) => {
          e.stopPropagation();
          closeSession(session.sessionId);
        }}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.stopPropagation();
            closeSession(session.sessionId);
          }
        }}
      >
        <X class="size-3" />
      </span>
    </button>
    {#each openViews as view (subagentPathKey(view.path))}
      {@const childViewed = sameAgentPath(selectedChildPath, view.path)}
      <button class="lobe childl group/childlobe {childViewed ? 'viewed' : ''}" onclick={() => selectChildView(session.sessionId, view.path)} title={view.path.join(' / ')}>
        <Bot class="size-3 shrink-0" />
        <span class="max-w-[80px] truncate">{view.path[view.path.length - 1]}</span>
        <span
          class="{childViewed
            ? 'text-primary-foreground/50 hover:bg-primary-foreground/20 hover:text-primary-foreground'
            : 'text-secondary-foreground/50 hover:bg-secondary-foreground/20 hover:text-secondary-foreground'} ml-0.5 hidden items-center justify-center rounded-full p-0.5 transition-colors md:flex md:opacity-0 md:group-hover/childlobe:opacity-100"
          role="button"
          tabindex="-1"
          title="Close view"
          onclick={(e) => {
            e.stopPropagation();
            void closeChildLobeView(session.sessionId, view.path);
          }}
          onkeydown={(e) => {
            if (e.key === 'Enter') {
              e.stopPropagation();
              void closeChildLobeView(session.sessionId, view.path);
            }
          }}
        >
          <X class="size-3" />
        </span>
      </button>
    {/each}
  </div>
{/snippet}

{#if sessionRegistry.activeSessions.length > 0}
  <div data-session-navigation class="session-pill-bar-root border-border bg-muted/30 relative z-30 flex shrink-0 flex-col gap-1.5 border-t px-2 pt-1.5 max-md:pb-1.5">
    {#if mobileActionsSessionId && sessionRegistry.sessions[mobileActionsSessionId]}
      {@const actionSession = sessionRegistry.sessions[mobileActionsSessionId]}
      <div class="bg-popover text-popover-foreground ring-foreground/10 flex items-center gap-2 rounded-2xl px-2 py-1 shadow-md ring-1">
        <div class="min-w-0 flex-1 px-1">
          <div class="truncate text-xs font-medium">{getSessionChipLabel(actionSession) ?? actionSession.workspaceName}</div>
          <div class="text-muted-foreground text-[11px]">Session actions</div>
        </div>
        {#await listSessionInvitees(actionSession.sessionId).catch(() => []) then users}
          {#if users.length}
            <button
              class="active:bg-accent active:text-accent-foreground flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
              onclick={() => {
                invitation = { sessionId: actionSession.sessionId, users };
                mobileActionsSessionId = null;
              }}
            >
              <UserPlus class="size-3" /> Invite to chat
            </button>
          {/if}
        {/await}
        <button
          class="active:bg-accent active:text-accent-foreground flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
          onclick={() => void archiveAndCloseSession(actionSession.sessionId)}
        >
          <Archive class="size-3" />
          <span>Archive</span>
        </button>
        <button
          class="text-destructive active:bg-destructive/10 flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium"
          onclick={() => closeFromTray(actionSession.sessionId)}
        >
          <X class="size-3" />
          <span>Close</span>
        </button>
      </div>
    {/if}

    <ScrollArea
      orientation="horizontal"
      class="shrink-0 [--scroll-area-horizontal-track:0px] md:[--scroll-area-horizontal-track:0.375rem]"
      bind:viewportRef={railEl}
      viewportProps={{ class: mobileActionsSessionId ? 'session-rail-flow' : undefined, tabindex: -1, [railGesture]: railPointerGesture }}
    >
      <div class="relative flex w-max shrink-0 items-center gap-1.5" bind:this={trackEl}>
        {#each sessionRegistry.activeSessions as session (session.sessionId)}
          {@const isViewed = sessionRegistry.viewedSessionId === session.sessionId}
          {@const hasPendingUi = uiQueue.hasRequestForSession(session.sessionId)}
          {@const chipLabel = getSessionChipLabel(session) ?? session.workspaceName}
          {@const openViews = sessionRegistry.getSubagentAttachments(session.sessionId).filter((attachment) => !attachment.closed)}
          {@const selectedChildPath = sessionRegistry.getSelectedSubagentPath(session.sessionId)}
          <!-- A phone chip opens no menu: the swipe-up tray is its action surface. -->
          {#if isMobileViewport()}
            {#if openViews.length > 0}
              {@render viewGroupChip(session, isViewed, hasPendingUi, chipLabel, openViews, selectedChildPath)}
            {:else}
              {@render sessionChip(session, isViewed, hasPendingUi, chipLabel)}
            {/if}
          {:else}
            <ContextMenu.Root open={openContextMenuSessionId === session.sessionId} onOpenChange={(open) => handleContextMenuOpenChange(session.sessionId, open)}>
              <ContextMenu.Trigger class="shrink-0">
                {#if openViews.length > 0}
                  {@render viewGroupChip(session, isViewed, hasPendingUi, chipLabel, openViews, selectedChildPath)}
                {:else}
                  {@render sessionChip(session, isViewed, hasPendingUi, chipLabel)}
                {/if}
              </ContextMenu.Trigger>
              <ContextMenu.Portal>
                <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-50 min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
                  <ContextMenu.Item
                    class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                    onSelect={(event) => void copySessionField(session.sessionId, 'id', session.sessionId, event)}
                  >
                    {#if copiedField?.sessionId === session.sessionId && copiedField.field === 'id'}
                      <Check class="size-4" />
                      Copied session ID
                    {:else}
                      <Copy class="size-4" />
                      Copy session ID
                    {/if}
                  </ContextMenu.Item>
                  {#if session.sessionFile}
                    <ContextMenu.Item
                      class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                      onSelect={(event) => void copySessionField(session.sessionId, 'file', session.sessionFile, event)}
                    >
                      {#if copiedField?.sessionId === session.sessionId && copiedField.field === 'file'}
                        <Check class="size-4" />
                        Copied session file
                      {:else}
                        <Copy class="size-4" />
                        Copy session file
                      {/if}
                    </ContextMenu.Item>
                  {/if}
                  {#await listSessionInvitees(session.sessionId).catch(() => []) then users}
                    {#if users.length}
                      <ContextMenu.Item
                        class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                        onSelect={() => (invitation = { sessionId: session.sessionId, users })}
                      >
                        <UserPlus class="size-4" /> Invite to chat
                      </ContextMenu.Item>
                    {/if}
                  {/await}
                  <ContextMenu.Separator class="bg-border -mx-1 my-1 h-px" />
                  <ContextMenu.Item
                    class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                    onSelect={() => closeSession(session.sessionId)}
                  >
                    <X class="size-4" />
                    Close session
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                    onSelect={() => void archiveAndCloseSession(session.sessionId)}
                  >
                    <Archive class="size-4" />
                    Archive session
                  </ContextMenu.Item>
                  <ContextMenu.Item
                    class="focus:bg-destructive/10 dark:focus:bg-destructive/20 text-destructive flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none"
                    onSelect={() => (deleteSessionId = session.sessionId)}
                  >
                    <Trash2 class="size-4" />
                    Delete session
                  </ContextMenu.Item>
                </ContextMenu.Content>
              </ContextMenu.Portal>
            </ContextMenu.Root>
          {/if}
        {/each}

        {#if sessionRegistry.viewedSessionId && !mobileActionsSessionId}
          <button
            class="border-muted-foreground/30 text-muted-foreground hover:border-muted-foreground/50 hover:text-foreground flex shrink-0 items-center gap-1 rounded-full border border-dashed px-2.5 py-1 text-xs transition-colors disabled:pointer-events-none disabled:opacity-40"
            title="New session in {sessionRegistry.viewed?.workspaceName}"
            onclick={() => newSessionInWorkspace(sessionRegistry.viewedSessionId!)}
          >
            <Plus class="size-3" />
            <span>New</span>
          </button>
        {/if}

        <div class="session-chip-insert-line" bind:this={insertLineEl} hidden></div>
      </div>
    </ScrollArea>
  </div>
{/if}

{#if invitation}
  <InviteToChatDialog sessionId={invitation.sessionId} users={invitation.users} onClose={() => (invitation = null)} />
{/if}

<Dialog.Root
  open={deleteSessionId !== null}
  onOpenChange={(open) => {
    if (!open) deleteSessionId = null;
  }}
>
  <Dialog.Content showCloseButton={false}>
    <Dialog.Header>
      <Dialog.Title>Delete session</Dialog.Title>
      <Dialog.Description>This will permanently delete this session file. This cannot be undone.</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (deleteSessionId = null)}>Cancel</Button>
      <Button variant="destructive" onclick={() => deleteSessionId !== null && void deleteActiveSession(deleteSessionId)}>Delete</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>

<style>
  @keyframes session-pill-swipe-nudge {
    0%,
    100% {
      transform: translateY(0);
    }

    35% {
      transform: translateY(-8px);
    }

    65% {
      transform: translateY(-3px);
    }
  }

  .session-pill-swipe-hint {
    animation: session-pill-swipe-nudge 900ms ease-in-out;
  }

  /* A mouse drag lifted this chip: it follows the pointer while the others
     shift aside and the drop slot holds an insert line. */
  :global(.session-chip-dragging) {
    position: relative;
    z-index: 6;
    box-shadow: 0 10px 24px var(--shadow-color);
    transition: box-shadow 160ms ease;
  }

  /* Tray open: the tray's chip pins at the rail centre and the rest are laid
     out around it, gliding when a pass swaps neighbours. */
  :global(.session-chip-flow) {
    position: absolute;
    transition:
      left 160ms ease,
      transform 160ms ease;
    will-change: left, transform;
  }

  :global(.session-rail-flow) {
    overflow: hidden !important;
    /* Flow mode owns the sideways gesture, so the browser must not claim it. */
    touch-action: none;
  }

  .session-chip-insert-line {
    position: absolute;
    top: 6px;
    z-index: 7;
    width: 3px;
    height: 22px;
    border-radius: 2px;
    background: var(--chart-2);
    box-shadow: 0 0 8px color-mix(in oklab, var(--chart-2) 80%, transparent);
    pointer-events: none;
  }

  .session-chip-insert-line[hidden] {
    display: none;
  }

  /* Lobed capsule: a parent session chip with its open child views attached
     as smaller lobes. The group carries data-session-chip, so the rail's drag
     and tray gestures treat it as one chip. */
  .lobe-group {
    display: flex;
    flex-shrink: 0;
    align-items: stretch;
    overflow: hidden;
    border-radius: 9999px;
    background: var(--secondary);
    color: var(--secondary-foreground);
  }

  .lobe-group .lobe {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 0.375rem;
    border: 0;
    background: transparent;
    cursor: pointer;
    font-family: inherit;
    transition: background-color 0.15s;
  }

  .lobe-group .lobe.root {
    padding: 0.25rem 0.6rem 0.25rem 0.25rem;
    font-size: 12px;
    font-weight: 500;
    color: var(--secondary-foreground);
  }

  .lobe-group .lobe.root:hover {
    background: color-mix(in oklab, var(--secondary-foreground) 8%, transparent);
  }

  .lobe-group .lobe.root.viewed,
  .lobe-group .lobe.root.viewed:hover {
    background: var(--primary);
    color: var(--primary-foreground);
  }

  .lobe-group .lobe.childl {
    min-height: 24px;
    padding: 0.2rem 0.55rem;
    font-size: 11px;
    font-weight: 500;
    color: color-mix(in oklab, var(--secondary-foreground) 85%, transparent);
    border-left: 1px solid color-mix(in oklab, var(--secondary-foreground) 18%, transparent);
  }

  .lobe-group .lobe.childl:hover {
    background: color-mix(in oklab, var(--secondary-foreground) 8%, transparent);
  }

  .lobe-group .lobe.childl.viewed,
  .lobe-group .lobe.childl.viewed:hover {
    background: var(--primary);
    color: var(--primary-foreground);
    border-left-color: transparent;
  }

  .lobe-group .lobe.childl + .lobe.childl.viewed {
    border-left-color: color-mix(in oklab, var(--primary-foreground) 18%, transparent);
  }
</style>
