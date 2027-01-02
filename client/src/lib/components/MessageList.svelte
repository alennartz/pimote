<script lang="ts">
  import InlineUser from './InlineUser.svelte';
  import TeamActivity from './TeamActivity.svelte';
  import { tick, onDestroy, onMount, untrack } from 'svelte';
  import { createHotkey } from '@tanstack/svelte-hotkeys';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import type { GetTreeResponseData, PimoteAgentMessage, StreamingMessage, AssistantRowUsage, ForkConversationResponseData } from '@pimote/shared';
  import { isPimoteTokenTotals, indexToolResultUsage, mentionChoices, summarizeAssistantRowUsage } from '@pimote/shared';
  import type { BashExecutionState, PerConversationState, SubagentAttachmentState } from '#lib/stores/conversation-registry.svelte.js';
  import { abortConversation, forkConversation, openExistingConversation, conversationRegistry, switchToConversation } from '#lib/stores/conversation-registry.svelte.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { directoryFor } from '#lib/stores/conversation-directory.svelte.js';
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
  import ConversationRotationControls from './ConversationRotationControls.svelte';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import Pause from '@lucide/svelte/icons/pause';
  import ArrowDown from '@lucide/svelte/icons/arrow-down';

  interface Props {
    /** When true, suppresses mutating actions and non-detached pointer interaction. */
    readOnly?: boolean;
    /** Render a detached transcript instead of the viewed conversation. */
    source?:
      | (Partial<PerConversationState> &
          Pick<PerConversationState, 'conversationId' | 'messages' | 'messageKeys' | 'toolExecutions'> & {
            toolExecutionsByMessageKey?: Readonly<Record<string, PerConversationState['toolExecutions']>>;
            assistantRowUsageByMessageKey?: Readonly<Record<string, AssistantRowUsage | null>>;
          })
      | null;
    /** Focus this persisted entry in a detached transcript. */
    anchorEntryId?: string | null;
    /** Explicit child source. Child state stays outside root conversations and URL routing. */
    child?: SubagentAttachmentState | null;
    navigationPending?: boolean;
    onAddToReply?: (conversationId: string, chip: ReplyChip, focus?: boolean) => boolean;
  }
  let { readOnly = false, source = null, anchorEntryId = null, child = null, navigationPending = false, onAddToReply }: Props = $props();

  let childSurface = $derived(source ? null : (child ?? conversationRegistry.viewedSubagentAttachment));
  let conversation = $derived(source ?? childSurface ?? conversationRegistry.viewedConversation);
  const addToReply = $derived.by(() => {
    const stage = onAddToReply;
    const conversationId = conversation?.conversationId;
    if (!stage || !conversationId || source || readOnly || conversationId !== conversationRegistry.viewedSurfaceConversationId) return;
    return (chip: ReplyChip, focus?: boolean) => stage(conversationId, chip, focus);
  });
  const showUsage = $derived(hasConversationFeature(conversation, 'usage'));
  const directory = $derived.by(() => {
    if (!conversation || childSurface || source) return;
    const view = directoryFor(conversation.conversationId);
    if (view?.conversationId === conversation.conversationId) return view;
  });
  const members = $derived(directory ? mentionChoices(directory, 'human', conversation?.team).map(({ member }) => member) : []);
  const agentRecipients = $derived(directory ? mentionChoices(directory, 'agent', conversation?.team).map(({ member }) => member) : []);
  const showUsernames = $derived(
    Boolean(conversation?.team) ||
      (hasConversationFeature(conversation, 'sharedChat') && (conversation?.chat?.participants.length ?? 0) > 1) ||
      (directory?.members.length ?? 0) > 2,
  );
  const defaultAgent = $derived.by(() => {
    if (!directory || conversation?.team || (!showUsernames && !conversation?.durable)) return;
    const localId = conversation?.conversationId.split('~').at(-1);
    return directory.members.find((member) => member.kind === 'coding' || (member.kind === 'agent' && member.id === localId));
  });
  const typingNameFormat = new Intl.ListFormat('en', { style: 'long', type: 'conjunction' });
  const history = $derived(!source && !childSurface && conversation?.durable ? new ConversationHistory(conversation.conversationId) : undefined);
  const transcript = $derived(history?.page ?? conversation);
  let surfaceToolExecutions = $derived(transcript?.toolExecutions ?? {});
  let forkBusy = $derived(Boolean(conversation?.isCompacting || conversation?.isNavigatingTree));
  let historyBusy = $derived(Boolean(conversation?.isStreaming || forkBusy));
  const canUseTree = $derived(!source && !readOnly && hasConversationFeature(conversation, 'treeNavigation'));
  const redoAction = $derived(canUseTree ? handleRedo : undefined);
  const canFork = $derived(!source && !readOnly && !childSurface && hasConversationFeature(conversation, 'fork'));
  const forkAction = $derived(canFork ? handleFork : undefined);
  let conversationForkPending = $state(false);
  const canConversationFork = $derived(
    Boolean(
      conversation &&
      !source &&
      !readOnly &&
      !childSurface &&
      !canFork &&
      hasConversationFeature(conversation, 'forkConversation') &&
      !conversationForkPending &&
      !historyBusy &&
      conversation.status === 'idle' &&
      !conversation.isRestoring &&
      !conversation.streamingMessage,
    ),
  );
  const conversationForkTipIndex = $derived.by(() => {
    if (!canConversationFork || !conversation) return -1;
    const message = conversation.messages.at(-1);
    if (message?.role !== 'assistant' || !message.entryId || message.aborted || message.errorMessage || message.display === false) return -1;
    return conversation.messages.length - 1;
  });
  function canForkExternalMessage(messageIndex: number | null): boolean {
    if (!canConversationFork || !conversation || messageIndex === null) return false;
    const message = conversation.messages[messageIndex];
    if (message?.role !== 'assistant' || !message.entryId || message.aborted || message.errorMessage || message.display === false) return false;
    return messageIndex === conversationForkTipIndex || message.canFork === true;
  }

  let conversationForkView = { active: true };
  $effect(() => {
    void conversationRegistry.viewedSurfaceConversationId;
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
    const conversationId = conversation?.conversationId;
    if (!conversationId) return;

    const result = await branchTreeStore.navigateInConversation(conversationId, entryId, opts);
    if (!result || result.cancelled || typeof result.editorText !== 'string') return;

    const currentDraft = conversationRegistry.getConversationState(conversationId)?.draftText ?? '';
    const editorText = result.editorText;
    if (needsDraftPrompt(currentDraft, editorText)) {
      const choice = await promptDraftChoice();
      const nextText = applyDraftChoice(currentDraft, editorText, choice);
      if (nextText !== null) {
        if (conversation) conversationRegistry.setDraftText(conversationId, nextText);
      }
    } else {
      if (conversation) conversationRegistry.setDraftText(conversationId, editorText);
    }
  }

  let forkRequest = $state<{ conversationId: string; entryId: string } | null>(null);
  let forkWorkspacePath = $state('');
  let forkPending = $state(false);
  let forkError = $state('');

  function handleFork(entryId: string) {
    if (!canFork || forkPending) {
      return;
    }
    const viewed = conversationRegistry.viewed;
    if (!viewed) {
      return;
    }
    forkWorkspacePath = viewed.workspacePath;
    forkError = '';
    forkRequest = { conversationId: viewed.conversationId, entryId };
  }

  async function submitFork(event: SubmitEvent) {
    event.preventDefault();
    if (!forkRequest || forkPending || !forkWorkspacePath.trim()) {
      return;
    }
    const { conversationId, entryId } = forkRequest;
    const currentDraft = conversationRegistry.getConversationState(conversationId)?.draftText ?? '';
    forkPending = true;
    forkError = '';
    try {
      const result = await forkConversation(conversationId, entryId, forkWorkspacePath.trim());
      forkRequest = null;
      if (!result) {
        return;
      }

      const { conversationId: newConversationId, selectedText } = result;
      let draft = selectedText || currentDraft;
      if (selectedText && needsDraftPrompt(currentDraft, selectedText) && conversationRegistry.viewedConversationId === conversationId) {
        draft = applyDraftChoice(currentDraft, selectedText, await promptDraftChoice()) ?? currentDraft;
      }
      if (draft) {
        conversationRegistry.setDraftText(newConversationId, draft);
      }
      if (conversationRegistry.viewedConversationId === conversationId) {
        conversationRegistry.switchTo(newConversationId);
        conversationRegistry.selectConversation(newConversationId);
      }
    } catch (error) {
      forkError = error instanceof Error ? error.message : 'Could not fork this conversation.';
    } finally {
      forkPending = false;
    }
  }

  async function handleConversationFork(entryId: string) {
    const conversationId = conversation?.conversationId;
    if (!conversationId || !conversation) return;
    const messageIndex = conversation.messages.findIndex((message) => message.entryId === entryId);
    if (messageIndex < 0 || !canForkExternalMessage(messageIndex)) return;
    const view = conversationForkView;
    const stillViewingSource = () => view.active && !navigationPending && !source && !readOnly && !childSurface && conversationRegistry.viewedConversationId === conversationId;
    if (!stillViewingSource()) return;
    conversationForkPending = true;

    try {
      const response = await connection.send({ type: 'fork_conversation', conversationId, entryId });
      if (!response.success) {
        conversationRegistry.openError = response.error ? `Could not fork conversation: ${response.error}` : 'Could not fork conversation.';
        return;
      }
      const fork = response.data as ForkConversationResponseData | undefined;
      if (
        typeof fork?.conversationId !== 'string' ||
        !fork.conversationId ||
        fork.conversationId === conversationId ||
        typeof fork.workspacePath !== 'string' ||
        !fork.workspacePath
      ) {
        conversationRegistry.openError = 'Could not open the fork: the server did not return a new conversation.';
        return;
      }
      if (!stillViewingSource()) return;
      const opened = await openExistingConversation(fork.conversationId, fork.workspacePath, { switchTo: false });
      if (!opened) {
        conversationRegistry.openError = 'The conversation was forked, but the new conversation could not be opened.';
        return;
      }
      if (stillViewingSource()) {
        switchToConversation(fork.conversationId);
      }
    } catch (error) {
      conversationRegistry.openError = error instanceof Error ? `Could not confirm the conversation fork: ${error.message}` : 'Could not confirm the conversation fork.';
    } finally {
      conversationForkPending = false;
    }
  }

  function handleAbort() {
    if (conversation && hasConversationFeature(conversation, 'cancel')) void abortConversation(conversation.conversationId);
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

  const liveMatches = $derived(findQueryDebounced && conversation ? findInConversation(conversation.messages, findQueryDebounced) : []);
  const findMatches = $derived(history?.matches.length ? [...history.matches, ...liveMatches] : liveMatches);
  const findPending = $derived(findQuery.trim() !== findQueryDebounced);
  const earlierCursor = $derived(history && conversation?.hasOlder ? conversation.messages[0]?.entryId : undefined);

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
    | { kind: 'viewed'; conversationId: string; entryId: string; turnEndEntryId?: string }
    | { kind: 'detached'; conversationId: string; entryId: string; source: NonNullable<Props['source']> };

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
    if (
      !conversation ||
      conversation.isNavigatingTree ||
      conversation.isStreaming ||
      conversation.isCompacting ||
      !conversation.branchEntryIds ||
      !hasUnambiguousToolResults(conversation.messages)
    )
      return false;
    const anchorIndex = conversation.branchEntryIds.indexOf(entryId);
    const endIndex = conversation.branchEntryIds.indexOf(turnEndEntryId);
    if (anchorIndex >= 0 && endIndex >= anchorIndex) return true;
    const ids = conversation.messages.map((message) => message.entryId);
    const messageAnchorIndex = ids.indexOf(entryId);
    const messageEndIndex = ids.indexOf(turnEndEntryId);
    return (
      messageAnchorIndex >= 0 && messageEndIndex >= messageAnchorIndex && ids.lastIndexOf(entryId) === messageAnchorIndex && ids.lastIndexOf(turnEndEntryId) === messageEndIndex
    );
  }

  function targetMatches(key: string, target: EntryTarget): boolean {
    if (conversation?.conversationId !== target.conversationId || messageEntryIds.get(target.entryId) !== key) return false;
    if (target.kind === 'detached') return source === target.source;
    return (
      !source &&
      conversationRegistry.viewedConversation?.conversationId === target.conversationId &&
      (!target.turnEndEntryId || currentBranchContainsTurn(target.entryId, target.turnEndEntryId))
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
        if (jump && target?.kind === 'viewed' && conversationRegistry.viewedConversation?.conversationId === target.conversationId) jump.invalidated();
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
      if (view.page && conversation?.messages.some((message) => message.entryId === entryId)) view.latest();
      else if (!(await view.open({ kind: 'around', entryId })) || view !== history) return;
    }
    return messageEntryIds.get(entryId);
  }

  export async function showPassage(quote: PassageQuote): Promise<boolean> {
    if (conversation?.conversationId !== quote.conversationId) return false;
    const key = quote.message.startsWith('entry:') ? await resolveEntry(quote.message.slice(6)) : quote.message.slice(4);
    if (!key) return false;
    wheel.cancel();
    mountEntryPage(key);
    await tick();
    const row = rowElements.get(key);
    if (!scrollContainer || !row?.isConnected || conversation?.conversationId !== quote.conversationId) return false;
    const range = passageRange(row, quote);
    if (!range) return false;
    clearPassage?.();
    clearPassage = revealPassage(scrollContainer, range);
    return true;
  }

  function showViewedEntry(conversationId: string, entryId: string, turnEndEntryId?: string, jump?: PendingTranscriptJump): boolean {
    if (source || !scrollContainer?.isConnected || conversation?.conversationId !== conversationId || conversationRegistry.viewedConversation?.conversationId !== conversationId)
      return false;
    if (turnEndEntryId !== undefined && !currentBranchContainsTurn(entryId, turnEndEntryId)) return false;
    const key = messageEntryIds.get(entryId);
    if (!key) return false;
    scrollToEntry(key, { kind: 'viewed', conversationId, entryId, turnEndEntryId }, jump);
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

  const hasPersistedEntries = $derived(Boolean(conversation && conversation.messages.some((message) => 'entryId' in message && typeof message.entryId === 'string')));

  $effect(() => {
    const conversationId = conversation?.conversationId;
    if (conversationId) branchTreeStore.cacheVersion(conversationId);
    if (!conversationId || !canUseTree || !hasPersistedEntries) {
      treeSnapshot = null;
      return;
    }
    // `branchTreeStore.cacheVersion(conversationId)` invalidates on agent_end and
    // full_resync; avoid cloning the cached tree on every intermediate message_end.
    void branchTreeStore.load(conversationId).then((snapshot) => {
      if (canUseTree && conversationRegistry.viewedConversation?.conversationId === conversationId) treeSnapshot = snapshot;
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
    const unregisterTranscript = conversationRegistry.registerTranscriptView(showViewedEntry);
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
    const first = conversation?.messages[0];
    if (source || history?.page || first?.role !== 'compactionSummary' || !first.entryId || first.display === false) return;
    const branch = conversation?.branchEntryIds;
    if (!branch) return;
    const index = branch.indexOf(first.entryId);
    if (index < 0) return;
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
    if (!conversation || history?.page) return entries;
    if (conversation.streamingMessage && conversation.streamingKey) {
      if (conversation.streamingMessage.display !== false) {
        entries.push({
          kind: 'message',
          key: conversation.streamingKey,
          message: conversation.streamingMessage,
          streaming: true,
          messageIndex: null,
        });
      }
    }
    for (const execution of Object.values(conversation.bashExecutions ?? {})) {
      entries.push({ kind: 'bash', key: `bash-${execution.id}`, execution });
    }
    return entries;
  });

  let toolResultUsageIndex = $derived.by(() => indexToolResultUsage(transcript?.messages ?? []));

  // Rendered window
  //
  // Building a transcript row costs about a millisecond, and a view that mounts
  // every row of a long conversation blocks the click that asked for it. A fresh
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

  const windowViewKey = $derived(conversation?.conversationId ?? '');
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
    const id = conversation?.conversationId;
    if (!id) return;
    await conversationRegistry.loadOlderMessages(id);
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
    if (entry.message.role !== 'assistant' || !conversation) return null;
    if (entry.streaming) return summarizeAssistantRowUsage(entry.message, conversation.messages, toolResultUsageIndex);
    if (entry.messageIndex === null) return null;
    if (source?.assistantRowUsageByMessageKey) return source.assistantRowUsageByMessageKey[entry.key] ?? null;
    if (history?.page) return summarizeAssistantRowUsage(entry.message, history.page.messages, toolResultUsageIndex);
    if (source) return summarizeAssistantRowUsage(entry.message, conversation.messages, toolResultUsageIndex);
    return conversationRegistry.getAssistantRowUsage(conversation.conversationId, entry.messageIndex, toolResultUsageIndex);
  }

  // Show streaming indicator when streaming but nothing visible has arrived yet.
  let showStreamingIndicator = $derived.by(() => {
    if (history?.page || !conversation?.isStreaming) return false;
    const streamingMessage = conversation.streamingMessage;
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
    if (detached && entryId && key) untrack(() => scrollToEntry(key, { kind: 'detached', conversationId: detached.conversationId, entryId, source: detached }));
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
    if (!conversation) return;
    try {
      await conversationRegistry.sendSurfaceCommand(conversation.conversationId, { type: 'abort_bash' });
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
    // so streaming conversations don't subscribe to activity timestamp updates.
    if (history?.page || conversation?.isStreaming) return null;
    // Touch `now` to re-evaluate on timer ticks
    void now;
    const lastActivity = conversation?.lastBotActivityTimestamp;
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
      {#if displayEntries.length === 0 && !conversation?.isStreaming}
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
      {:else if !source && conversation?.durable && conversation.hasOlder && windowStart === 0}
        <button type="button" class="text-muted-foreground hover:text-foreground mx-auto block p-3 text-sm" disabled={conversation.loadingOlder} onclick={loadOlderMessages}>
          {conversation.loadingOlder ? 'Loading…' : 'Load earlier messages'}
        </button>
        {#if conversation.historyError}<p role="alert" class="text-destructive text-center text-sm">{conversation.historyError}</p>{/if}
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
            <BashExecution
              execution={entry.execution}
              onCancel={!readOnly && hasConversationFeature(conversation, 'shell') ? () => handleBashCancel(entry.execution.id) : undefined}
            />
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
              conversationId={conversation?.conversationId ?? ''}
              cwd={conversation?.cwd}
              subagentRootConversationId={childSurface?.rootConversationId ?? conversation?.conversationId ?? ''}
              agentPath={childSurface?.path}
              abandonedBranchCount={alternateCount(entry)}
              manager={Boolean(source)}
              {showUsernames}
              members={isHumanMessage(entry.message) ? members : agentRecipients}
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
      {#if conversation?.isCompacting}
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
  {#if !source && !readOnly && !conversation?.durable && !mobileViewport && stickyEntryId}
    {@const stickyEntry = displayEntries.find((entry) => entry.kind === 'message' && entry.key === stickyEntryId)}
    {#if stickyEntry && stickyEntry.kind === 'message' && stickyEntry.message.role === 'user' && conversation?.conversationId}
      {#key stickyEntryId}
        <div class="sticky-host" style={listClientWidth ? `--band-w: ${listClientWidth}px` : undefined}>
          <StickyUserPreview
            message={stickyEntry.message}
            {showUsernames}
            {members}
            conversationId={conversation.conversationId}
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

  {#if !source && !readOnly && conversation?.team}
    <TeamActivity conversationId={conversation.conversationId} />
  {/if}
  {#if !source && !readOnly && hasConversationFeature(conversation, 'sharedChat') && conversation?.chat}
    {@const kickoff = !conversation.isStreaming ? conversation.chat.kickoff : undefined}
    {@const manualHeld = kickoff?.manualHeld ?? kickoff?.held ?? false}
    {@const typingUsers = showUsernames ? (conversation.chat.typingUsers ?? []).filter((username) => username !== (directory?.projectedUser ?? userIdentity.connectionName)) : []}
    {#if kickoff || typingUsers.length}
      <div class="mx-auto flex w-(--conversation-column) shrink-0 flex-wrap items-center gap-2.5 max-md:py-1.5">
        {#if manualHeld || typingUsers.length}
          <div class="pointer-events-none min-w-0 flex-1" role="status">
            <div class="text-muted-foreground max-w-full text-left text-[13px] wrap-anywhere">
              {#if manualHeld}
                <p class="text-warning flex items-center gap-1">
                  <Pause class="size-3 fill-current" />{#if kickoff?.heldBy}<span>
                      Held by <InlineUser username={kickoff.heldBy} conversationId={conversation.conversationId} />
                    </span>{:else}On hold{/if}
                </p>
              {/if}
              {#if typingUsers.length}<p>
                  {#each typingNameFormat.formatToParts(typingUsers) as part, i (i)}{#if part.type === 'element'}<InlineUser
                        username={part.value}
                        conversationId={conversation.conversationId}
                      />{:else}{part.value}{/if}{/each}
                  {typingUsers.length === 1 ? 'is' : 'are'} typing…
                </p>{/if}
            </div>
          </div>
        {/if}
        {#if kickoff}
          {#key conversation.conversationId}
            <ChatKickoff conversationId={conversation.conversationId} {kickoff} />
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
        <Dialog.Title>Fork conversation</Dialog.Title>
        <Dialog.Description>Keep this working directory or enter a different one. The original conversation stays open.</Dialog.Description>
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
          <Button type="submit" disabled={forkPending || !forkWorkspacePath.trim()}>{forkPending ? 'Forking…' : 'Fork conversation'}</Button>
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
    <div class="absolute right-3 {conversation?.chat?.kickoff && !conversation.isStreaming ? 'bottom-20' : 'bottom-3'}">
      {#key conversationRegistry.viewedConversationId}
        <ConversationRotationControls onabort={conversation?.isStreaming && hasConversationFeature(conversation, 'cancel') ? handleAbort : undefined} />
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
    height: var(--conversation-working-height, auto);
    text-align: right;
    font-size: 0.7rem;
    color: var(--muted-foreground);
    opacity: 0.6;
    padding-right: 4px;
    line-height: 24px;
  }
</style>
