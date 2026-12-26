<script lang="ts">
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { createHotkey } from '@tanstack/svelte-hotkeys';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import type { GetTreeResponseData, PimoteAgentMessage, StreamingMessage, AssistantRowUsage, ForkConversationResponseData } from '@pimote/shared';
  import { isPimoteTokenTotals, indexToolResultUsage, summarizeAssistantRowUsage } from '@pimote/shared';
  import type { BashExecutionState, PerSessionState, SubagentAttachmentState } from '#lib/stores/session-registry.svelte.js';
  import { abortSession, forkSession, openExistingSession, sessionRegistry, switchToSession } from '#lib/stores/session-registry.svelte.js';
  import { hasSessionFeature } from '#lib/session-harness.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { conversations } from '#lib/stores/conversations.svelte.js';
  import { branchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
  import { abandonedBranchCounts } from '#lib/branch-tree.js';
  import { findInConversation, type FindMatch } from '#lib/conversation-find.js';
  import { ConversationHistory } from '#lib/conversation-history.svelte.js';
  import { previousUserAbove, type PendingTranscriptJump, type UserMessagePosition } from '#lib/transcript-navigation.js';
  import { needsDraftPrompt, applyDraftChoice, type DraftChoice } from '#lib/draft-policy.js';
  import { createTranscriptWheel } from '#lib/transcript-wheel.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import QuoteSelection from './QuoteSelection.svelte';
  import { passageRange, revealPassage } from '#lib/passage-navigation.js';
  import type { PassageQuote, ReplyChip } from '#lib/rich/interactive/replies.js';
  import Message from './Message.svelte';
  import StickyUserPreview from './StickyUserPreview.svelte';
  import ConversationFindBar from './ConversationFindBar.svelte';
  import BashExecution from './BashExecution.svelte';
  import StreamingIndicator from './StreamingIndicator.svelte';
  import ChatKickoff from './ChatKickoff.svelte';
  import SessionRotationControls from './SessionRotationControls.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import Pause from '@lucide/svelte/icons/pause';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';
  import CornerDownRight from '@lucide/svelte/icons/corner-down-right';

  interface Props {
    /** When true, suppresses mutating actions and non-detached pointer interaction. */
    readOnly?: boolean;
    /** Render a detached transcript instead of the viewed session. */
    source?:
      | (Partial<PerSessionState> &
          Pick<PerSessionState, 'sessionId' | 'messages' | 'messageKeys' | 'toolExecutions'> & {
            toolExecutionsByMessageKey?: Readonly<Record<string, PerSessionState['toolExecutions']>>;
            assistantRowUsageByMessageKey?: Readonly<Record<string, AssistantRowUsage | null>>;
          })
      | null;
    /** Focus this persisted entry in a detached transcript. */
    anchorEntryId?: string | null;
    /** Explicit child source. Child state stays outside root sessions and URL routing. */
    child?: SubagentAttachmentState | null;
    navigationPending?: boolean;
    onAddToReply?: (sessionId: string, chip: ReplyChip, focus?: boolean) => boolean;
  }
  let { readOnly = false, source = null, anchorEntryId = null, child = null, navigationPending = false, onAddToReply }: Props = $props();

  let childSurface = $derived(source ? null : (child ?? sessionRegistry.viewedSubagentAttachment));
  let session = $derived(source ?? childSurface ?? sessionRegistry.viewedConversation);
  const addToReply = $derived.by(() => {
    const stage = onAddToReply;
    const sessionId = session?.sessionId;
    if (!stage || !sessionId || source || readOnly || sessionId !== sessionRegistry.viewedSurfaceSessionId) return;
    return (chip: ReplyChip, focus?: boolean) => stage(sessionId, chip, focus);
  });
  const showUsage = $derived(hasSessionFeature(session, 'usage'));
  const showUsernames = $derived(hasSessionFeature(session, 'sharedChat') && (session?.chat?.participants.length ?? 0) > 1);
  const typingNameFormat = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });
  const history = $derived(!source && !childSurface && session?.durable ? new ConversationHistory(session.sessionId) : undefined);
  const transcript = $derived(history?.page ?? session);
  let surfaceToolExecutions = $derived(transcript?.toolExecutions ?? {});
  let forkBusy = $derived(Boolean(session?.isCompacting || session?.isNavigatingTree));
  let historyBusy = $derived(Boolean(session?.isStreaming || forkBusy));
  const canUseTree = $derived(!source && !readOnly && hasSessionFeature(session, 'treeNavigation'));
  const redoAction = $derived(canUseTree ? handleRedo : undefined);
  const canFork = $derived(!source && !readOnly && !childSurface && hasSessionFeature(session, 'fork'));
  const forkAction = $derived(canFork ? handleFork : undefined);
  let conversationForkPending = $state(false);
  let openingHandoffSource = $state(false);
  const handoffOrigin = $derived(!childSurface ? session?.handedOffFrom : undefined);

  async function openHandoffSource() {
    const origin = handoffOrigin;
    if (!origin || openingHandoffSource) return;
    if (sessionRegistry.isActiveSession(origin.sessionId)) {
      switchToSession(origin.sessionId);
      if (origin.entryId) {
        void tick().then(() => sessionRegistry.showTranscriptEntry(origin.sessionId, origin.entryId!));
      }
      return;
    }
    openingHandoffSource = true;
    try {
      const opened = await openExistingSession(origin.sessionId, undefined, { switchTo: true, reportFailure: true });
      if (opened && origin.entryId) {
        void tick().then(() => sessionRegistry.showTranscriptEntry(origin.sessionId, origin.entryId!));
      }
    } finally {
      openingHandoffSource = false;
    }
  }
  const canConversationFork = $derived(
    Boolean(
      session &&
      !source &&
      !readOnly &&
      !childSurface &&
      !canFork &&
      hasSessionFeature(session, 'forkConversation') &&
      !conversationForkPending &&
      !historyBusy &&
      session.status === 'idle' &&
      !session.isRestoring &&
      !session.streamingMessage,
    ),
  );
  const conversationForkTipIndex = $derived.by(() => {
    if (!canConversationFork || !session) return -1;
    const message = session.messages.at(-1);
    if (message?.role !== 'assistant' || !message.entryId || message.aborted || message.errorMessage || message.display === false) return -1;
    return session.messages.length - 1;
  });
  function canForkExternalMessage(messageIndex: number | null): boolean {
    if (!canConversationFork || !session || messageIndex === null) return false;
    const message = session.messages[messageIndex];
    if (message?.role !== 'assistant' || !message.entryId || message.aborted || message.errorMessage || message.display === false) return false;
    return messageIndex === conversationForkTipIndex || message.canFork === true;
  }

  let conversationForkView = { active: true };
  $effect(() => {
    void sessionRegistry.viewedSurfaceSessionId;
    const view = { active: !navigationPending };
    conversationForkView = view;
    return () => {
      view.active = false;
    };
  });

  // Transcript redo and draft flow

  let draftDialogOpen = $state(false);
  let draftDialogResolve: ((choice: DraftChoice) => void) | null = $state(null);

  function promptDraftChoice(): Promise<DraftChoice> {
    return new Promise<DraftChoice>((resolve) => {
      draftDialogResolve = resolve;
      draftDialogOpen = true;
    });
  }

  function resolveDraft(choice: DraftChoice) {
    draftDialogResolve?.(choice);
    draftDialogResolve = null;
    draftDialogOpen = false;
  }

  async function handleRedo(entryId: string, opts?: { compactionPrompt?: string }) {
    // Child surfaces retain identity-preserving redo and tree navigation. Root
    // lifecycle actions remain unavailable to a child transcript.
    if (!canUseTree) return;
    const sessionId = session?.sessionId;
    if (!sessionId) return;

    const result = await branchTreeStore.navigateInSession(sessionId, entryId, opts);
    if (!result || result.cancelled || typeof result.editorText !== 'string') return;

    const currentDraft = sessionRegistry.getSessionState(sessionId)?.draftText ?? '';
    const editorText = result.editorText;
    if (needsDraftPrompt(currentDraft, editorText)) {
      const choice = await promptDraftChoice();
      const nextText = applyDraftChoice(currentDraft, editorText, choice);
      if (nextText !== null) {
        if (session) sessionRegistry.setDraftText(sessionId, nextText);
      }
    } else {
      if (session) sessionRegistry.setDraftText(sessionId, editorText);
    }
  }

  let forkRequest = $state<{ sessionId: string; entryId: string } | null>(null);
  let forkWorkspacePath = $state('');
  let forkPending = $state(false);
  let forkError = $state('');

  function handleFork(entryId: string) {
    if (!canFork || forkPending) {
      return;
    }
    const viewed = sessionRegistry.viewed;
    if (!viewed) {
      return;
    }
    forkWorkspacePath = viewed.workspacePath;
    forkError = '';
    forkRequest = { sessionId: viewed.sessionId, entryId };
  }

  async function submitFork(event: SubmitEvent) {
    event.preventDefault();
    if (!forkRequest || forkPending || !forkWorkspacePath.trim()) {
      return;
    }
    const { sessionId, entryId } = forkRequest;
    const currentDraft = sessionRegistry.getSessionState(sessionId)?.draftText ?? '';
    forkPending = true;
    forkError = '';
    try {
      const result = await forkSession(sessionId, entryId, forkWorkspacePath.trim());
      forkRequest = null;
      if (!result) {
        return;
      }

      const { sessionId: newSessionId, selectedText } = result;
      let draft = selectedText || currentDraft;
      if (selectedText && needsDraftPrompt(currentDraft, selectedText) && sessionRegistry.viewedSessionId === sessionId) {
        draft = applyDraftChoice(currentDraft, selectedText, await promptDraftChoice()) ?? currentDraft;
      }
      if (draft) {
        sessionRegistry.setDraftText(newSessionId, draft);
      }
      if (sessionRegistry.viewedSessionId === sessionId) {
        sessionRegistry.switchTo(newSessionId);
        sessionRegistry.selectSession(newSessionId);
      }
    } catch (error) {
      forkError = error instanceof Error ? error.message : 'Could not fork this session.';
    } finally {
      forkPending = false;
    }
  }

  async function handleConversationFork(entryId: string) {
    const sessionId = session?.sessionId;
    if (!sessionId || !session) return;
    const messageIndex = session.messages.findIndex((message) => message.entryId === entryId);
    if (messageIndex < 0 || !canForkExternalMessage(messageIndex)) return;
    const view = conversationForkView;
    const stillViewingSource = () => view.active && !navigationPending && !source && !readOnly && !childSurface && sessionRegistry.viewedSessionId === sessionId;
    if (!stillViewingSource()) return;
    conversationForkPending = true;

    try {
      const response = await connection.send({ type: 'fork_conversation', sessionId, entryId });
      if (!response.success) {
        sessionRegistry.openError = response.error ? `Could not fork conversation: ${response.error}` : 'Could not fork conversation.';
        return;
      }
      const fork = response.data as ForkConversationResponseData | undefined;
      if (typeof fork?.sessionId !== 'string' || !fork.sessionId || fork.sessionId === sessionId || typeof fork.workspacePath !== 'string' || !fork.workspacePath) {
        sessionRegistry.openError = 'Could not open the fork: the server did not return a new session.';
        return;
      }
      if (!stillViewingSource()) return;
      const opened = await openExistingSession(fork.sessionId, fork.workspacePath, { switchTo: false });
      if (!opened) {
        sessionRegistry.openError = 'The conversation was forked, but the new session could not be opened.';
        return;
      }
      if (stillViewingSource()) {
        switchToSession(fork.sessionId);
      }
    } catch (error) {
      sessionRegistry.openError = error instanceof Error ? `Could not confirm the conversation fork: ${error.message}` : 'Could not confirm the conversation fork.';
    } finally {
      conversationForkPending = false;
    }
  }

  function handleAbort() {
    if (session && hasSessionFeature(session, 'cancel')) void abortSession(session.sessionId);
  }

  const wheel = createTranscriptWheel();
  let scrollContainer: HTMLDivElement | undefined = $state();
  let showJumpToLatest = $state(false);

  let treeSnapshot = $state<GetTreeResponseData | null>(null);
  // eslint-disable-next-line svelte/prefer-svelte-reactivity -- imperative DOM registry, never rendered
  const rowElements = new Map<string, HTMLElement>();
  let stickyEntryId = $state<string | null>(null);
  let jumpEntryId = $state<string | null>(null);
  let focusedEntryKey = $state<string | null>(null);
  let mobileViewport = $state(false);
  let findOpen = $state(false);
  let findQuery = $state('');
  let activeFindMatch = $state<FindMatch | null>(null);
  let findBar: ConversationFindBar | undefined = $state();
  let rowResizeObserver: ResizeObserver | null = null;
  let stickyFrame: number | null = null;
  let listClientWidth = $state<number | null>(null);

  const messageEntryIds = $derived.by(() => {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- freshly built lookup inside $derived
    const ids = new Map<string, string>();
    for (const entry of displayEntries) {
      if (entry.kind !== 'message') continue;
      const id = 'entryId' in entry.message && typeof entry.message.entryId === 'string' ? entry.message.entryId : undefined;
      if (id) ids.set(id, entry.key);
    }
    return ids;
  });

  // Keystrokes must not rescan the transcript: matches derive from the
  // debounced query, and an empty query clears immediately.
  let findQueryDebounced = $state('');
  $effect(() => {
    const query = findQuery.trim();
    if (!query) {
      findQueryDebounced = '';
      return;
    }
    const timer = setTimeout(() => (findQueryDebounced = query), 150);
    return () => clearTimeout(timer);
  });

  const liveMatches = $derived(findQueryDebounced && session ? findInConversation(session.messages, findQueryDebounced) : []);
  const findMatches = $derived(history?.matches.length ? [...history.matches, ...liveMatches] : liveMatches);
  const findPending = $derived(findQuery.trim() !== findQueryDebounced);
  const earlierCursor = $derived(history && session?.hasOlder ? session.messages[0]?.entryId : undefined);

  $effect(() => {
    const view = history;
    const query = findQueryDebounced;
    const before = earlierCursor;
    if (findPending) return;
    untrack(() => {
      activeFindMatch = null;
      view?.resetFind(before);
      if (view && query && before && !liveMatches.length) void view.open({ kind: 'before', entryId: before }, query);
    });
    return () => view?.cancel();
  });

  async function findEarlier() {
    const view = history;
    if (!view?.before) return;
    const page = await view.open({ kind: 'before', entryId: view.before }, findQueryDebounced);
    if (page && view === history) void onFindMatch(view.matches[0]);
  }

  const branchCounts = $derived.by(() => (treeSnapshot ? abandonedBranchCounts(treeSnapshot.tree) : new Map<string, number>()));

  function alternateCount(entry: DisplayEntry): number {
    if (entry.kind !== 'message') return 0;
    const id = 'entryId' in entry.message && typeof entry.message.entryId === 'string' ? entry.message.entryId : undefined;
    return id ? (branchCounts.get(id) ?? 0) : 0;
  }

  function registerRow(node: HTMLElement, key: string) {
    rowElements.set(key, node);
    if (!rowResizeObserver && typeof ResizeObserver !== 'undefined') rowResizeObserver = new ResizeObserver(updateStickyTargets);
    rowResizeObserver?.observe(node);
    return {
      destroy() {
        rowResizeObserver?.unobserve(node);
        if (rowElements.get(key) === node) rowElements.delete(key);
      },
    };
  }

  function isHumanMessage(message: PimoteAgentMessage | StreamingMessage) {
    return message.role === 'user' && (!('author' in message) || !message.author || message.author.kind === 'human');
  }

  // Sticky selection is geometry-driven. Optimistic prompts are appended at the
  // transcript tail, so they cannot qualify for the top preview at creation.
  function transcriptPositions(): UserMessagePosition[] {
    const positions: UserMessagePosition[] = [];
    for (const entry of displayEntries) {
      if (entry.kind !== 'message' || !isHumanMessage(entry.message)) continue;
      const node = rowElements.get(entry.key);
      if (!node) continue;
      positions.push({
        entryId: entry.key,
        role: 'user',
        bottom: node.getBoundingClientRect().bottom,
      });
    }
    return positions;
  }

  function updateStickyTargets(): void {
    if (!scrollContainer || stickyFrame !== null) return;
    stickyFrame = requestAnimationFrame(() => {
      stickyFrame = null;
      if (!scrollContainer) return;
      const top = scrollContainer.getBoundingClientRect().top;
      const positions = transcriptPositions();
      const virtualizedTarget = previousUserBefore(windowStart);
      // The sticky preview overlays the top of the viewport (~39px tall), so a
      // row is only truly visible once its bottom clears the band it covers.
      stickyEntryId = previousUserTarget(positions, top, 40, virtualizedTarget);
      jumpEntryId = previousUserTarget(positions, top, -4, virtualizedTarget);
    });
  }

  function mountEntryPage(key: string): void {
    const index = displayEntries.findIndex((entry) => entry.key === key);
    if (index < 0 || index >= windowStart) return;
    const anchor = displayEntries[Math.max(0, index - TRANSCRIPT_PREPARE_ROWS)];
    if (!anchor) return;
    windowAnchor = { view: windowViewKey, key: anchor.key };
  }

  type EntryTarget =
    | { kind: 'viewed'; sessionId: string; entryId: string; turnEndEntryId?: string }
    | { kind: 'detached'; sessionId: string; entryId: string; source: NonNullable<Props['source']> };

  function hasUnambiguousToolResults(messages: ReadonlyArray<PimoteAgentMessage>): boolean {
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral sets inside pure helper
    const calls = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral sets inside pure helper
    const results = new Set<string>();
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- local ephemeral sets inside pure helper
    const pending = new Set<string>();
    for (const message of messages) {
      if (message.role === 'assistant') {
        pending.clear();
        for (const block of message.content) {
          if (block.type !== 'tool_call' || !block.toolCallId) continue;
          if (calls.has(block.toolCallId) || results.has(block.toolCallId)) return false;
          calls.add(block.toolCallId);
          pending.add(block.toolCallId);
        }
      } else if (message.role === 'toolResult') {
        for (const block of message.content) {
          if (block.type !== 'tool_result' || !block.toolCallId) continue;
          if (results.has(block.toolCallId) || (calls.has(block.toolCallId) && !pending.has(block.toolCallId))) return false;
          results.add(block.toolCallId);
          pending.delete(block.toolCallId);
        }
      }
    }
    return true;
  }

  function currentBranchContainsTurn(entryId: string, turnEndEntryId: string): boolean {
    if (!session || session.isNavigatingTree || session.isStreaming || session.isCompacting || !session.branchEntryIds || !hasUnambiguousToolResults(session.messages))
      return false;
    const anchorIndex = session.branchEntryIds.indexOf(entryId);
    const endIndex = session.branchEntryIds.indexOf(turnEndEntryId);
    if (anchorIndex >= 0 && endIndex >= anchorIndex) return true;
    const ids = session.messages.map((message) => message.entryId);
    const messageAnchorIndex = ids.indexOf(entryId);
    const messageEndIndex = ids.indexOf(turnEndEntryId);
    return (
      messageAnchorIndex >= 0 && messageEndIndex >= messageAnchorIndex && ids.lastIndexOf(entryId) === messageAnchorIndex && ids.lastIndexOf(turnEndEntryId) === messageEndIndex
    );
  }

  function targetMatches(key: string, target: EntryTarget): boolean {
    if (session?.sessionId !== target.sessionId || messageEntryIds.get(target.entryId) !== key) return false;
    if (target.kind === 'detached') return source === target.source;
    return (
      !source && sessionRegistry.viewedConversation?.sessionId === target.sessionId && (!target.turnEndEntryId || currentBranchContainsTurn(target.entryId, target.turnEndEntryId))
    );
  }

  function scrollToEntry(key: string | null, target?: EntryTarget, jump?: PendingTranscriptJump): void {
    if (!key) return;
    wheel.cancel();
    mountEntryPage(key);
    void tick().then(() => {
      if (jump && !jump.isCurrent()) {
        jump.settled();
        return;
      }
      const row = rowElements.get(key);
      if (!row?.isConnected || (target && !targetMatches(key, target))) {
        if (jump && target?.kind === 'viewed' && sessionRegistry.viewedConversation?.sessionId === target.sessionId) jump.invalidated();
        else jump?.settled();
        return;
      }
      jump?.settled();
      if (target) {
        focusedEntryKey = key;
        row.focus({ preventScroll: true });
      }
      // Offscreen blocks fold and correct scrollTop, interrupting smooth scroll mid-jump.
      row.scrollIntoView({ behavior: 'auto', block: 'center' });
    });
  }

  let clearPassage: (() => void) | undefined;

  async function resolveEntry(entryId: string) {
    const view = history;
    view?.cancel();
    if (view && !messageEntryIds.has(entryId)) {
      if (view.page && session?.messages.some((message) => message.entryId === entryId)) view.latest();
      else if (!(await view.open({ kind: 'around', entryId })) || view !== history) return;
    }
    return messageEntryIds.get(entryId);
  }

  export async function showPassage(quote: PassageQuote): Promise<boolean> {
    if (session?.sessionId !== quote.sessionId) return false;
    const key = quote.message.startsWith('entry:') ? await resolveEntry(quote.message.slice(6)) : quote.message.slice(4);
    if (!key) return false;
    wheel.cancel();
    mountEntryPage(key);
    await tick();
    const row = rowElements.get(key);
    if (!scrollContainer || !row?.isConnected || session?.sessionId !== quote.sessionId) return false;
    const range = passageRange(row, quote);
    if (!range) return false;
    clearPassage?.();
    clearPassage = revealPassage(scrollContainer, range);
    return true;
  }

  function showViewedEntry(sessionId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump): boolean {
    if (source || !scrollContainer?.isConnected || session?.sessionId !== sessionId || sessionRegistry.viewedConversation?.sessionId !== sessionId) return false;
    if (turnEndEntryId !== undefined && !currentBranchContainsTurn(entryId, turnEndEntryId)) return false;
    const key = messageEntryIds.get(entryId);
    if (!key) return false;
    scrollToEntry(key, { kind: 'viewed', sessionId, entryId, turnEndEntryId }, jump);
    return true;
  }

  function closeFind(): void {
    findOpen = false;
    findQuery = '';
    activeFindMatch = null;
  }

  async function onFindMatch(match: FindMatch) {
    activeFindMatch = match;
    const fallbackIndex = match.messageKey.startsWith('message-') ? Number(match.messageKey.slice(8)) : -1;
    const fallbackEntry = fallbackIndex >= 0 ? displayEntries.find((entry) => entry.kind === 'message' && entry.messageIndex === fallbackIndex) : undefined;
    const key = fallbackEntry?.key ?? (await resolveEntry(match.messageKey));
    if (!key || activeFindMatch?.messageKey !== match.messageKey) return;
    // scrollToEntry mounts a page before scrolling when the match is outside the window.
    scrollToEntry(key);
  }

  function isActiveFindEntry(entry: DisplayEntry): boolean {
    if (entry.kind !== 'message' || !activeFindMatch) return false;
    if (activeFindMatch.messageKey === entry.key || ('entryId' in entry.message && activeFindMatch.messageKey === entry.message.entryId)) return true;
    return activeFindMatch.messageKey === `message-${entry.messageIndex ?? -1}`;
  }

  function isInsideDialog(target: EventTarget | null): boolean {
    return target instanceof Element && target.closest('[role="dialog"], [aria-modal="true"]') !== null;
  }

  createHotkey(
    'Mod+F',
    (event) => {
      if (isInsideDialog(event.target)) return;
      event.preventDefault();
      findOpen = true;
      void tick().then(() => findBar?.focusInput());
    },
    { ignoreInputs: false, preventDefault: false },
  );

  createHotkey(
    'Escape',
    () => {
      closeFind();
    },
    () => ({ enabled: findOpen, ignoreInputs: false, ignoreDefaultPrevented: true }),
  );

  // Centering one prompt can bring several older prompts into view. Step
  // through those too, until the reader scrolls away from the last jump.
  let promptJump: { key: string; top: number } | undefined;
  createHotkey(
    'Alt+ArrowUp',
    async (event) => {
      if (isInsideDialog(event.target) || event.isComposing || !scrollContainer) return;
      event.preventDefault();
      const last = promptJump;
      const index = last?.top === scrollContainer.scrollTop ? displayEntries.findIndex((entry) => entry.key === last.key) : -1;
      const start = index >= 0 ? index : showingLatest() ? displayEntries.length : -1;
      const key = start >= 0 ? previousUserBefore(start) : jumpEntryId;
      if (!key) return;
      focusedEntryKey = key;
      scrollToEntry(key);
      await tick();
      if (scrollContainer && focusedEntryKey === key) promptJump = { key, top: scrollContainer.scrollTop };
    },
    { ignoreInputs: false, ignoreDefaultPrevented: true, preventDefault: false },
  );

  // Mod+End pins the transcript to the bottom even while typing in a text field,
  // unless focus is inside a modal dialog. Plain End is left to focus targets:
  // the composer uses it to exit history recall.
  createHotkey(
    'Mod+End',
    (event) => {
      if (isInsideDialog(event.target)) return;
      event.preventDefault();
      scrollToBottom();
    },
    { ignoreInputs: false, preventDefault: false },
  );

  const hasPersistedEntries = $derived(Boolean(session && session.messages.some((message) => 'entryId' in message && typeof message.entryId === 'string')));

  $effect(() => {
    const sessionId = session?.sessionId;
    if (sessionId) branchTreeStore.cacheVersion(sessionId);
    if (!sessionId || !canUseTree || !hasPersistedEntries) {
      treeSnapshot = null;
      return;
    }
    // `branchTreeStore.cacheVersion(sessionId)` invalidates on agent_end and
    // full_resync; avoid cloning the cached tree on every intermediate message_end.
    void branchTreeStore.load(sessionId).then((snapshot) => {
      if (canUseTree && sessionRegistry.viewedConversation?.sessionId === sessionId) treeSnapshot = snapshot;
    });
  });

  $effect(() => {
    // Recompute sticky and jump targets after rows, the rendered window, or
    // message layout changes.
    displayEntries.length;
    windowStart;
    void tick().then(() => {
      updateStickyTargets();
      schedulePreparation();
    });
  });

  $effect(() => {
    const first = findMatches[0];
    if (findPending || !findQuery.trim() || !first) {
      if (!findQuery.trim()) activeFindMatch = null;
      return;
    }
    if (
      !activeFindMatch ||
      !findMatches.some((match) => match.messageKey === activeFindMatch?.messageKey && match.blockIndex === activeFindMatch.blockIndex && match.offset === activeFindMatch.offset)
    ) {
      untrack(() => void onFindMatch(first));
    }
  });

  onMount(() => {
    const media = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 640px)') : null;
    const updateMobile = () => (mobileViewport = media?.matches ?? false);
    updateMobile();
    media?.addEventListener?.('change', updateMobile);
    const resize = () => updateStickyTargets();
    window.addEventListener('resize', resize);
    const unregisterTranscript = sessionRegistry.registerTranscriptView(showViewedEntry);
    return () => {
      unregisterTranscript();
      media?.removeEventListener?.('change', updateMobile);
      window.removeEventListener('resize', resize);
    };
  });

  export function showingLatest(): boolean {
    return !history?.page && !!scrollContainer && !showJumpToLatest && scrollContainer.scrollTop >= -1 && scrollContainer.clientHeight > 0 && savedDisplayEntries.length > 0;
  }

  // Native smooth scrolling can keep targeting the old distance from the top.
  // Prepending mid-animation then skips the entire new page on the next frame.
  let scrolling = false;
  let scrollEndTimer: ReturnType<typeof setTimeout> | undefined;

  function onScroll() {
    showJumpToLatest = (scrollContainer?.scrollTop ?? 0) < -1;
    updateStickyTargets();
    if (wheel.active) return resumePaging();
    scrolling = true;
    if (scrollContainer && !('onscrollend' in scrollContainer)) {
      clearTimeout(scrollEndTimer);
      scrollEndTimer = setTimeout(resumePaging, 120);
    }
  }

  function resumePaging() {
    scrolling = false;
    scheduleEdgeCheck();
    schedulePreparation();
  }

  type DisplayEntry =
    | { kind: 'message'; key: string; message: PimoteAgentMessage | StreamingMessage; streaming: boolean; messageIndex: number | null }
    | { kind: 'bash'; key: string; execution: BashExecutionState };

  // Pi puts the summary first in model context. Show it at its native
  // branch position instead, after the retained rows and before new turns.
  const beforeCompaction = $derived.by(() => {
    const first = session?.messages[0];
    if (source || history?.page || first?.role !== 'compactionSummary' || !first.entryId || first.display === false) return;
    const branch = session?.branchEntryIds;
    if (!branch) return;
    const index = branch.indexOf(first.entryId);
    if (index < 0) return;
    // eslint-disable-next-line svelte/prefer-svelte-reactivity -- immutable snapshot lookup
    return new Set(branch.slice(0, index));
  });

  let savedDisplayEntries = $derived.by(() => {
    if (!transcript) return [] as DisplayEntry[];
    const entries: DisplayEntry[] = [];
    let summaryIndex = 0;
    for (let i = 0; i < transcript.messages.length; i++) {
      const msg = transcript.messages[i];
      if (msg.display === false) continue;
      if (beforeCompaction && msg.entryId && beforeCompaction.has(msg.entryId)) summaryIndex = entries.length;
      entries.push({
        kind: 'message',
        key: transcript.messageKeys?.[i] ?? `fallback-${i}`,
        message: msg as PimoteAgentMessage | StreamingMessage,
        streaming: false,
        // Keep the native index even when display:false entries are filtered out.
        messageIndex: i,
      });
    }
    if (summaryIndex > 0) {
      const summary = entries.shift()!;
      entries.splice(summaryIndex, 0, summary);
    }
    return entries;
  });

  // Keep saved row identities stable while streaming usage snapshots change.
  let displayEntries = $derived.by(() => {
    const entries: DisplayEntry[] = [...savedDisplayEntries];
    if (!session || history?.page) return entries;
    if (session.streamingMessage && session.streamingKey) {
      if (session.streamingMessage.display !== false) {
        entries.push({
          kind: 'message',
          key: session.streamingKey,
          message: session.streamingMessage,
          streaming: true,
          messageIndex: null,
        });
      }
    }
    for (const execution of Object.values(session.bashExecutions ?? {})) {
      entries.push({ kind: 'bash', key: `bash-${execution.id}`, execution });
    }
    return entries;
  });

  let toolResultUsageIndex = $derived.by(() => indexToolResultUsage(transcript?.messages ?? []));

  // Rendered window
  //
  // Building a transcript row costs about a millisecond, and a view that mounts
  // every row of a long session blocks the click that asked for it. A fresh
  // view mounts the tail, and the rows above the reader's reach are prepared
  // while the main thread is idle, so a scroll gesture never builds rows inside
  // its own frame.
  //
  // The window start is a row key rather than an index: the tail slides
  // forward as messages arrive, and a key-anchored start stays put. The anchor
  // carries the view identity, so a view change needs no reset and a stale key
  // from the previous transcript cannot anchor the new one.
  const TRANSCRIPT_WINDOW_ROWS = 60;
  const TRANSCRIPT_PREPARE_ROWS = 40;
  /** Leave time to paint each wheel frame even when rows contain rich output. */
  const TRANSCRIPT_GLIDE_ROWS = 4;
  /** Mounted content kept above the reader. */
  const TRANSCRIPT_PREPARE_BUFFER_PX = 2400;
  /** Depth at which to refill on the next frame rather than waiting for idle. */
  const TRANSCRIPT_EDGE_PX = 600;

  let windowAnchor = $state<{ view: string; key: string } | null>(null);

  const windowViewKey = $derived(session?.sessionId ?? '');
  const tailWindowStart = $derived(Math.max(0, displayEntries.length - TRANSCRIPT_WINDOW_ROWS));
  const windowStart = $derived.by(() => {
    const anchor = windowAnchor;
    if (!anchor || anchor.view !== windowViewKey) return tailWindowStart;
    // A row that left the transcript (resync, replacement) unanchors the window.
    const index = displayEntries.findIndex((entry) => entry.key === anchor.key);
    return index >= 0 ? index : tailWindowStart;
  });
  const visibleEntries = $derived(displayEntries.slice(windowStart));

  async function loadOlderMessages() {
    const id = session?.sessionId;
    if (!id) return;
    await sessionRegistry.loadOlderMessages(id);
    if (windowViewKey === id && displayEntries.length) windowAnchor = { view: id, key: displayEntries[0].key };
  }

  async function loadAdjacent(kind: 'before' | 'after') {
    const view = history;
    const entryId = kind === 'before' ? view?.page?.firstId : view?.page?.lastId;
    if (!view || !entryId) return;
    const page = await view.open({ kind, entryId });
    if (!page || view !== history) return;
    const adjacent = kind === 'before' ? page.lastId : page.firstId;
    if (adjacent) scrollToEntry(messageEntryIds.get(adjacent) ?? null);
  }

  function previousUserBefore(end: number): string | null {
    for (let index = end - 1; index >= 0; index -= 1) {
      const entry = displayEntries[index];
      if (entry.kind === 'message' && isHumanMessage(entry.message)) return entry.key;
    }
    return null;
  }

  function previousUserTarget(positions: readonly UserMessagePosition[], viewportTop: number, threshold: number, virtualizedTarget: string | null): string | null {
    return previousUserAbove(positions, viewportTop, threshold) ?? virtualizedTarget;
  }

  function prepareWindow(): void {
    if (windowStart === 0) return;
    const rows = wheel.active ? TRANSCRIPT_GLIDE_ROWS : TRANSCRIPT_PREPARE_ROWS;
    const anchor = displayEntries[Math.max(0, windowStart - rows)];
    if (anchor) windowAnchor = { view: windowViewKey, key: anchor.key };
  }

  // Changing the range under a dragged native thumb can move the reader by
  // an entire prepended page on the next pointer movement.
  let scrollbarPointer: number | null = null;

  function onPointerDown(event: PointerEvent): void {
    wheel.cancel();
    const sc = scrollContainer;
    if (!sc || event.target !== sc || event.button !== 0 || event.pointerType === 'touch') return;
    // Overlay scrollbars target the scroller too, but have no measurable gutter.
    const x = event.clientX - sc.getBoundingClientRect().left - sc.clientLeft;
    if (sc.offsetWidth === sc.clientWidth || x < 0 || x >= sc.clientWidth) scrollbarPointer = event.pointerId;
  }

  function releaseScrollbar(event: PointerEvent | FocusEvent): void {
    if (scrollbarPointer === null || ('pointerId' in event && event.pointerId !== scrollbarPointer)) return;
    scrollbarPointer = null;
    scheduleEdgeCheck();
    schedulePreparation();
  }

  // In a bottom-origin scroller, scrollTop is zero at the tail and negative above it.
  function nearWindowStart(limit: number): boolean {
    const sc = scrollContainer;
    return !scrolling && scrollbarPointer === null && !!sc && sc.clientHeight > 0 && windowStart > 0 && sc.scrollHeight - sc.clientHeight + sc.scrollTop <= limit;
  }

  let prepareScheduled = false;
  let prepareHandle: number | ReturnType<typeof setTimeout> | null = null;

  /**
   * Keep the prepared pages ahead of the reader. Idle callbacks come first, so
   * the rows are built outside the reader's scroll frame.
   */
  function schedulePreparation(): void {
    if (prepareScheduled) return;
    prepareScheduled = true;
    const prepare = () => {
      prepareScheduled = false;
      prepareHandle = null;
      if (!nearWindowStart(TRANSCRIPT_PREPARE_BUFFER_PX)) return;
      prepareWindow();
      schedulePreparation();
    };
    // The timeout keeps browsers without idle callbacks, and hidden tabs, moving.
    prepareHandle = typeof requestIdleCallback === 'function' ? requestIdleCallback(prepare, { timeout: 300 }) : setTimeout(prepare, 16);
  }

  function cancelPreparation(): void {
    if (prepareHandle === null) return;
    if (typeof cancelIdleCallback === 'function') cancelIdleCallback(prepareHandle as number);
    clearTimeout(prepareHandle as ReturnType<typeof setTimeout>);
    prepareHandle = null;
    prepareScheduled = false;
  }

  let edgeFrame: number | null = null;

  /**
   * A gesture can outrun the prepared pages. Fill the gap at the next frame
   * instead of leaving the reader at the edge of the transcript.
   */
  function scheduleEdgeCheck(): void {
    if (edgeFrame !== null) return;
    edgeFrame = requestAnimationFrame(() => {
      edgeFrame = null;
      if (!nearWindowStart(TRANSCRIPT_EDGE_PX)) return;
      prepareWindow();
      schedulePreparation();
    });
  }

  function getAssistantRowUsage(entry: Extract<DisplayEntry, { kind: 'message' }>): AssistantRowUsage | null {
    if (entry.message.role !== 'assistant' || !session) return null;
    if (entry.streaming) return summarizeAssistantRowUsage(entry.message, session.messages, toolResultUsageIndex);
    if (entry.messageIndex === null) return null;
    if (source?.assistantRowUsageByMessageKey) return source.assistantRowUsageByMessageKey[entry.key] ?? null;
    if (history?.page) return summarizeAssistantRowUsage(entry.message, history.page.messages, toolResultUsageIndex);
    if (source) return summarizeAssistantRowUsage(entry.message, session.messages, toolResultUsageIndex);
    return sessionRegistry.getAssistantRowUsage(session.sessionId, entry.messageIndex, toolResultUsageIndex);
  }

  // Show streaming indicator when streaming but nothing visible has arrived yet.
  let showStreamingIndicator = $derived.by(() => {
    if (history?.page || !session?.isStreaming) return false;
    const streamingMessage = session.streamingMessage;
    // A hidden in-flight message renders no row, so the turn must still show as running.
    if (streamingMessage?.display === false) return true;
    return !streamingMessage || streamingMessage.content.length === 0;
  });

  function scrollToBottom() {
    history?.latest();
    promptJump = undefined;
    wheel.cancel();
    clearTimeout(scrollEndTimer);
    scrolling = false;
    cancelPreparation();
    windowAnchor = null;
    if (scrollContainer) scrollContainer.scrollTop = 0;
    showJumpToLatest = false;
  }

  $effect(() => {
    void windowViewKey;
    focusedEntryKey = null;
    clearPassage?.();
    scrollToBottom();
  });

  $effect(() => {
    const detached = source;
    const entryId = anchorEntryId;
    const key = detached && entryId ? messageEntryIds.get(entryId) : null;
    if (detached && entryId && key) untrack(() => scrollToEntry(key, { kind: 'detached', sessionId: detached.sessionId, entryId, source: detached }));
  });

  $effect(() => {
    const el = scrollContainer;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      listClientWidth = el.clientWidth;
      schedulePreparation();
      updateStickyTargets();
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  async function handleBashCancel(_executionId: string): Promise<void> {
    if (!session) return;
    try {
      await sessionRegistry.sendSurfaceCommand(session.sessionId, { type: 'abort_bash' });
    } catch (error) {
      console.error('Failed to send bash abort:', error);
    }
  }

  // Last bot activity display — auto-updates every 15 seconds
  let now = $state(Date.now());
  const activityInterval = setInterval(() => {
    now = Date.now();
  }, 15_000);
  onDestroy(() => {
    clearPassage?.();
    wheel.cancel();
    clearInterval(activityInterval);
    clearTimeout(scrollEndTimer);
    if (stickyFrame !== null) cancelAnimationFrame(stickyFrame);
    if (edgeFrame !== null) cancelAnimationFrame(edgeFrame);
    cancelPreparation();
    rowResizeObserver?.disconnect();
    rowResizeObserver = null;
  });

  let lastActivityText = $derived.by(() => {
    // Don't show during active streaming — check before reading timestamp or `now`
    // so streaming sessions don't subscribe to activity timestamp updates.
    if (history?.page || session?.isStreaming) return null;
    // Touch `now` to re-evaluate on timer ticks
    void now;
    const lastActivity = session?.lastBotActivityTimestamp;
    if (!lastActivity) return null;
    return formatRelativeTime(lastActivity);
  });
</script>

<svelte:window onpointerup={releaseScrollbar} onpointercancel={releaseScrollbar} onblur={releaseScrollbar} />

<div class="message-list-wrapper">
  <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (Keyboard scrolling takes over from the wheel in this focusable region.) -->
  <div
    class="message-list"
    role="region"
    aria-label="Conversation transcript"
    tabindex="0"
    bind:this={scrollContainer}
    onpointerdown={onPointerDown}
    onkeydown={wheel.cancel}
    onwheel={wheel.onWheel}
    onscroll={onScroll}
    onscrollend={resumePaging}
  >
    <div class="message-list-inner" class:pointer-events-none={readOnly && !source}>
      {#if handoffOrigin}
        <div class="handoff-banner">
          <CornerDownRight class="text-muted-foreground size-3.5 shrink-0" aria-hidden="true" />
          <span class="min-w-0 flex-1 truncate">Handed off from "{handoffOrigin.title || 'previous conversation'}"</span>
          {#if !readOnly}
            <button type="button" class="handoff-source-btn" disabled={openingHandoffSource} onclick={() => void openHandoffSource()}> Open source </button>
          {/if}
        </div>
      {/if}

      {#if displayEntries.length === 0 && !session?.isStreaming}
        <div class="empty-state">
          <p>No messages yet</p>
        </div>
      {/if}

      {#if history?.page}
        {#if history.page.hasOlder && windowStart === 0}
          <button type="button" class="text-muted-foreground hover:text-foreground mx-auto block p-3 text-sm" disabled={history.loading} onclick={() => loadAdjacent('before')}>
            Load earlier messages
          </button>
        {/if}
      {:else if !source && session?.durable && session.hasOlder && windowStart === 0}
        <button type="button" class="text-muted-foreground hover:text-foreground mx-auto block p-3 text-sm" disabled={session.loadingOlder} onclick={loadOlderMessages}>
          {session.loadingOlder ? 'Loading…' : 'Load earlier messages'}
        </button>
        {#if session.historyError}<p role="alert" class="text-destructive text-center text-sm">{session.historyError}</p>{/if}
      {/if}
      {#each visibleEntries as entry (entry.key)}
        <div
          class="transcript-row"
          class:find-active={isActiveFindEntry(entry)}
          use:registerRow={entry.key}
          data-message-key={entry.key}
          tabindex="-1"
          aria-current={focusedEntryKey === entry.key ? 'location' : undefined}
        >
          {#if entry.kind === 'bash'}
            <BashExecution execution={entry.execution} onCancel={!readOnly && hasSessionFeature(session, 'shell') ? () => handleBashCancel(entry.execution.id) : undefined} />
          {:else}
            {@const turnTokens = !entry.streaming && 'turnTokenUsage' in entry.message ? entry.message.turnTokenUsage : undefined}
            <Message
              message={entry.message}
              streaming={entry.streaming}
              messageKey={entry.key}
              assistantRowUsage={showUsage ? getAssistantRowUsage(entry) : null}
              turnTokenUsage={showUsage && isPimoteTokenTotals(turnTokens) ? turnTokens : undefined}
              {addToReply}
              {showPassage}
              sessionId={session?.sessionId ?? ''}
              cwd={session?.cwd}
              subagentRootSessionId={childSurface?.rootSessionId ?? session?.sessionId ?? ''}
              agentPath={childSurface?.path}
              abandonedBranchCount={alternateCount(entry)}
              manager={Boolean(source)}
              {showUsernames}
              {members}
              {defaultAgent}
              {readOnly}
              {historyBusy}
              {forkBusy}
              toolExecutions={source?.toolExecutionsByMessageKey ? (source.toolExecutionsByMessageKey[entry.key] ?? {}) : surfaceToolExecutions}
              store={canUseTree ? branchTreeStore : undefined}
              onRedo={redoAction}
              onFork={forkAction ?? (canForkExternalMessage(entry.messageIndex) ? handleConversationFork : undefined)}
            />
          {/if}
        </div>
      {/each}

      {#if history?.page?.hasNewer}
        <button type="button" class="text-muted-foreground hover:text-foreground mx-auto block p-3 text-sm" disabled={history.loading} onclick={() => loadAdjacent('after')}>
          Load later messages
        </button>
      {/if}
      <!-- Streaming indicator (agent is working but no content yet) -->
      {#if showStreamingIndicator}
        <div class="streaming-indicator-row">
          <StreamingIndicator />
        </div>
      {/if}

      <!-- Compacting indicator (context compaction runs in the transcript's tail) -->
      {#if session?.isCompacting}
        <div class="compacting-indicator-row">
          <StreamingIndicator />
          <span class="compacting-label">Compacting context…</span>
        </div>
      {/if}

      {#if lastActivityText}
        <div class="last-activity">
          {lastActivityText}
        </div>
      {/if}
    </div>
  </div>
  {#if scrollContainer && addToReply}
    {#key windowViewKey}<QuoteSelection container={scrollContainer} {addToReply} />{/key}
  {/if}
  {#if !source && !readOnly && !session?.durable && !mobileViewport && stickyEntryId}
    {@const stickyEntry = displayEntries.find((entry) => entry.kind === 'message' && entry.key === stickyEntryId)}
    {#if stickyEntry && stickyEntry.kind === 'message' && stickyEntry.message.role === 'user' && session?.sessionId}
      {#key stickyEntryId}
        <div class="sticky-host" style={listClientWidth ? `--band-w: ${listClientWidth}px` : undefined}>
          <StickyUserPreview
            message={stickyEntry.message}
            {showUsernames}
            sessionId={session.sessionId}
            abandonedBranchCount={alternateCount(stickyEntry)}
            {historyBusy}
            {forkBusy}
            store={canUseTree ? branchTreeStore : undefined}
            onRedo={redoAction}
            onFork={forkAction}
            onJump={() => scrollToEntry(stickyEntryId)}
          />
        </div>
      {/key}
    {/if}
  {/if}
  {#if history?.error}<p role="alert" class="text-destructive text-center text-sm">{history.error}</p>{/if}
  {#if findOpen}
    <div class="findbar-host">
      <ConversationFindBar
        bind:this={findBar}
        bind:query={findQuery}
        matches={findPending ? [] : findMatches}
        loading={findPending || history?.loading}
        active={activeFindMatch}
        failed={Boolean(history?.error)}
        onEarlier={history?.before && findQueryDebounced && !findPending ? findEarlier : undefined}
        onMatch={onFindMatch}
        onClose={closeFind}
      />
    </div>
  {/if}

  {#if mobileViewport && jumpEntryId}
    <button class="jump-up" onclick={() => scrollToEntry(jumpEntryId)} title="Jump to previous message" aria-label="Jump to previous message">↑</button>
  {/if}

  {#if !source && !readOnly && hasSessionFeature(session, 'sharedChat') && session?.chat}
    {@const kickoff = !session.isStreaming ? session.chat.kickoff : undefined}
    {@const manualHeld = kickoff?.manualHeld ?? kickoff?.held ?? false}
    {@const typingUsers = showUsernames ? (session.chat.typingUsers ?? []).filter((username) => username !== userIdentity.connectionName) : []}
    {#if kickoff || typingUsers.length}
      <div class="mx-auto flex w-(--session-column) shrink-0 flex-wrap items-center gap-2.5 max-md:py-1.5">
        {#if manualHeld || typingUsers.length}
          <div class="pointer-events-none min-w-0 flex-1" role="status">
            <div class="text-muted-foreground max-w-full text-left text-[13px] wrap-anywhere">
              {#if manualHeld}
                <p class="text-warning flex items-center gap-1"><Pause class="size-3 fill-current" />{kickoff?.heldBy ? `Held by ${kickoff.heldBy}` : 'On hold'}</p>
              {/if}
              {#if typingUsers.length}<p>{typingNameFormat.format(typingUsers)} {typingUsers.length === 1 ? 'is' : 'are'} typing…</p>{/if}
            </div>
          </div>
        {/if}
        {#if kickoff}
          {#key session.sessionId}
            <ChatKickoff sessionId={session.sessionId} {kickoff} />
          {/key}
        {/if}
      </div>
    {/if}
  {/if}

  <!-- Draft conflict dialog -->
  <Dialog.Root
    open={forkRequest !== null}
    onOpenChange={(open) => {
      if (!open && !forkPending) {
        forkRequest = null;
      }
    }}
  >
    <Dialog.Content showCloseButton={false}>
      <Dialog.Header>
        <Dialog.Title>Fork session</Dialog.Title>
        <Dialog.Description>Keep this working directory or enter a different one. The original session stays open.</Dialog.Description>
      </Dialog.Header>
      <form class="grid gap-4" onsubmit={submitFork}>
        <label class="grid gap-2 text-sm font-medium">
          Working directory
          <input
            class="border-input w-full rounded-md border bg-transparent px-3 py-2 font-mono text-sm"
            bind:value={forkWorkspacePath}
            required
            disabled={forkPending}
            spellcheck={false}
          />
        </label>
        {#if forkError}<p class="text-destructive text-sm" role="alert">{forkError}</p>{/if}
        <Dialog.Footer>
          <Button
            type="button"
            variant="outline"
            disabled={forkPending}
            onclick={() => {
              forkRequest = null;
            }}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={forkPending || !forkWorkspacePath.trim()}>{forkPending ? 'Forking…' : 'Fork session'}</Button>
        </Dialog.Footer>
      </form>
    </Dialog.Content>
  </Dialog.Root>

  <Dialog.Root
    open={draftDialogOpen}
    onOpenChange={(open) => {
      if (!open) resolveDraft('ignore');
    }}
  >
    <Dialog.Content showCloseButton={false}>
      <Dialog.Header>
        <Dialog.Title>Draft conflict</Dialog.Title>
        <Dialog.Description>The editor already has text. How should the redone message be combined?</Dialog.Description>
      </Dialog.Header>
      <Dialog.Footer>
        <Button variant="outline" onclick={() => resolveDraft('ignore')}>Ignore</Button>
        <Button variant="outline" onclick={() => resolveDraft('prepend')}>Prepend</Button>
        <Button variant="outline" onclick={() => resolveDraft('append')}>Append</Button>
        <Button onclick={() => resolveDraft('replace')}>Replace</Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>

  {#if !source && !readOnly && isMobileViewport()}
    <div class="absolute right-3 {session?.chat?.kickoff && !session.isStreaming ? 'bottom-20' : 'bottom-3'}">
      {#key sessionRegistry.viewedSessionId}
        <SessionRotationControls onabort={session?.isStreaming && hasSessionFeature(session, 'cancel') ? handleAbort : undefined} />
      {/key}
    </div>
  {/if}

  <!-- Scroll to bottom button -->
  {#if showJumpToLatest || history?.page}
    <button class="scroll-to-bottom" aria-label="Jump to latest" onclick={scrollToBottom}>
      <ArrowDown size={18} />
    </button>
  {/if}
</div>

<style>
  .message-list-wrapper {
    position: relative;
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }

  /* Spans only the scroll container's client area (scrollbar gutter
     excluded) so the banner centers on the same axis as the chat frame. */
  .sticky-host {
    position: absolute;
    top: 0;
    left: 0;
    width: var(--band-w, 100%);
    z-index: 8;
    pointer-events: none;
  }

  .message-list {
    position: relative;
    flex: 1;
    display: flex;
    flex-direction: column-reverse;
    overflow-x: hidden;
    overflow: hidden auto;
    -webkit-overflow-scrolling: touch;
    scroll-behavior: auto;
  }

  .message-list:focus-visible {
    outline: none;
  }

  .transcript-row {
    position: relative;
    border-radius: 0.4rem;
  }

  .transcript-row[aria-current='location'],
  .transcript-row.find-active {
    background: color-mix(in oklch, var(--accent) 14%, transparent);
    outline: 1px solid color-mix(in oklch, var(--accent) 45%, transparent);
  }

  .jump-up {
    position: absolute;
    right: 0.75rem;
    bottom: 0.75rem;
    z-index: 10;
    display: none;
    width: 2.4rem;
    height: 2.4rem;
    align-items: center;
    justify-content: center;
    border: 1px solid var(--border);
    border-radius: 999px;
    background: var(--secondary);
    color: var(--secondary-foreground);
    box-shadow: 0 2px 8px var(--shadow-color);
    cursor: pointer;
    font-size: 1.2rem;
  }

  @media (max-width: 640px) {
    .jump-up {
      top: 0.75rem;
      display: flex;
      opacity: 0.5;
    }
  }

  .findbar-host {
    position: absolute;
    z-index: 20;
    top: 0;
    right: 0;
    left: 0;
    pointer-events: none;
  }

  .findbar-host :global(.findbar) {
    pointer-events: auto;
    margin-top: 0.5rem;
  }

  .message-list-inner {
    flex: none;
    min-height: 100%;
    width: 100%;
    max-width: calc(var(--transcript-width, 852px) + 32px);
    margin: 0 auto;
    padding: 16px 16px 24px;
  }

  .message-list-wrapper:has(:global([data-rotation-controls])) .message-list-inner {
    padding-bottom: 60px;
  }

  .message-list-wrapper:has(:global([data-rotation-controls])) .last-activity {
    padding-inline-end: 3.25rem;
  }

  .empty-state {
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 48px 16px;
    color: var(--muted-foreground);
    font-size: 0.9rem;
  }

  .handoff-banner {
    display: flex;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
    padding: 8px 12px;
    border-radius: 0.5rem;
    border: 1px solid var(--border);
    background: color-mix(in srgb, var(--secondary) 60%, transparent);
    color: var(--muted-foreground);
    font-size: 0.8125rem;
  }

  .handoff-source-btn {
    flex-shrink: 0;
    cursor: pointer;
    border: none;
    background: none;
    padding: 2px 6px;
    border-radius: 0.375rem;
    color: var(--primary);
    font-size: 0.8125rem;
    font-weight: 500;
    transition: background-color 0.15s;
  }

  .handoff-source-btn:hover {
    background: color-mix(in srgb, var(--primary) 12%, transparent);
    text-decoration: underline;
  }

  .handoff-source-btn:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .streaming-indicator-row {
    /* Use the bottom inset between message_end and agent_end. */
    height: 0;
    padding-left: 38px;
  }

  .compacting-indicator-row {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 0 4px 38px;
  }

  .compacting-label {
    font-size: 0.85rem;
    color: var(--muted-foreground);
  }

  .scroll-to-bottom {
    position: absolute;
    bottom: 16px;
    left: 50%;
    transform: translateX(-50%);
    width: 40px;
    height: 40px;
    border-radius: 50%;
    background: var(--secondary);
    color: var(--secondary-foreground);
    border: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    box-shadow: 0 2px 8px var(--shadow-color);
    transition:
      background-color 0.15s,
      transform 0.15s;
    z-index: 10;
  }

  .scroll-to-bottom:hover {
    background: var(--accent);
    transform: translateX(-50%) scale(1.05);
  }

  .scroll-to-bottom:active {
    transform: translateX(-50%) scale(0.95);
  }

  .last-activity {
    /* Replace the composer’s Working row without moving the pinned transcript. */
    height: var(--session-working-height, auto);
    text-align: right;
    font-size: 0.7rem;
    color: var(--muted-foreground);
    opacity: 0.6;
    padding-right: 4px;
    line-height: 24px;
  }
</style>
