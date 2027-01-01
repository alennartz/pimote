import type { ChangeHistoryAnchor, ChangeHistoryBranchPreview } from '@pimote/shared';
import type { PendingTranscriptJump } from '../transcript-navigation.js';

type TranscriptActions = {
  showEntry(conversationId: string, entryId: string, turnEndEntryId: string, jump: PendingTranscriptJump): boolean;
  navigate(url: string): void;
  isCurrent?(): boolean;
};

function pendingJump(actions: TranscriptActions, url: string): PendingTranscriptJump {
  const doc = typeof document === 'undefined' ? undefined : document;
  const origin = doc?.activeElement;
  let active = true;
  const settle = () => {
    if (!active) {
      return;
    }
    active = false;
    for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) {
      doc?.removeEventListener(type, settle, true);
    }
    doc?.removeEventListener('focusin', focusChanged, true);
  };
  function focusChanged(event: FocusEvent): void {
    if (origin?.isConnected && event.target !== origin) {
      settle();
    }
  }
  for (const type of ['pointerdown', 'keydown', 'touchstart', 'wheel']) {
    doc?.addEventListener(type, settle, true);
  }
  doc?.addEventListener('focusin', focusChanged, true);
  const isCurrent = () => active && (actions.isCurrent?.() ?? true);
  return {
    isCurrent,
    invalidated() {
      const navigate = isCurrent();
      settle();
      if (navigate) {
        actions.navigate(url);
      }
    },
    settled: settle,
  };
}

export function showTranscript(target: { conversationId: string; historyId: string; pointId: number; anchor: ChangeHistoryAnchor }, actions: TranscriptActions): void {
  if (target.anchor.kind !== 'available') {
    return;
  }
  const url = `${reviewHref(target.conversationId, target.historyId)}/transcript/${target.pointId}`;
  if (target.anchor.branch !== 'current' || !target.anchor.turnEndEntryId) {
    actions.navigate(url);
    return;
  }
  const jump = pendingJump(actions, url);
  try {
    if (!actions.showEntry(target.anchor.conversationId, target.anchor.entryId, target.anchor.turnEndEntryId, jump)) {
      jump.invalidated();
    }
  } catch (error) {
    jump.settled();
    throw error;
  }
}

export function reviewHref(conversationId: string, historyId: string, repoIds?: ReadonlyArray<string>): string {
  return `/${reviewPath(conversationId, historyId, repoIds)}`;
}

function reviewPath(conversationId: string, historyId: string, repoIds?: ReadonlyArray<string>): `change-history/${string}/${string}` {
  const path = `change-history/${encodeURIComponent(conversationId)}/${encodeURIComponent(historyId)}` as const;
  if (repoIds === undefined) {
    return path;
  }
  const params = new URLSearchParams();
  if (repoIds.length === 0) {
    params.append('repo', '');
  }
  for (const id of repoIds) {
    params.append('repo', id);
  }
  return `${path}?${params.toString()}`;
}

export function previewReviewPath(conversationId: string, preview: ChangeHistoryBranchPreview) {
  return reviewPath(conversationId, preview.historyId, preview.repoIds);
}

export function repoIdsFromSearchParams(params: Pick<URLSearchParams, 'has' | 'getAll'>): ReadonlyArray<string> | undefined {
  if (!params.has('repo')) {
    return undefined;
  }
  return params.getAll('repo').filter((id) => id !== '');
}
