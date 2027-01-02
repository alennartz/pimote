<script lang="ts">
  import { untrack, tick, type Snippet } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import { beforeNavigate } from '$app/navigation';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { abortConversation, replaceConversationWithFresh, resumeArchivedConversation, conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { connection, isConnectionLossError } from '#lib/stores/connection.svelte.js';
  import { commandStore } from '#lib/stores/command-store.svelte.js';
  import { editorTextRequest } from '#lib/stores/input-bar.svelte.js';
  import { getExtensionUiQueue } from '#lib/stores/extension-ui-queue.svelte.js';
  import { branchTreeStore } from '#lib/stores/branch-tree-store.svelte.js';
  import { recapDialog } from '#lib/stores/recap-dialog.svelte.js';
  import { loginStore } from '#lib/stores/login-store.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { composerPolicy } from '#lib/composer-policy.js';
  import { compactConversation, completionActionId, doneRevision } from './rotation-view.js';
  import ConversationReferences from './ConversationReferences.svelte';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import InlineMentions from './InlineMentions.svelte';
  import { fileReferenceToken } from '#lib/conversation-mentions.js';
  import { projectReferences } from '#lib/conversation-reference.js';
  import CommandAutocomplete from './CommandAutocomplete.svelte';
  import ChatDeliveryButton from './ChatDeliveryButton.svelte';
  import { extractFileRefPrefix, resolveFileRefSelection } from '#lib/file-ref-prefix.js';
  import { uploadImages } from '#lib/image-upload.js';
  import { caretOnFirstVisualRow, caretOnLastVisualRow } from '#lib/caret-visual-rows.js';
  import AttachmentChip from './AttachmentChip.svelte';
  import type { FileAttachment, TaskWorkspace } from '@pimote/shared';
  import RestoreForSend from '#lib/workspaces/RestoreForSend.svelte';
  import { MAX_DIFF_QUOTES, mentionChoices, type MentionChoice, splitAttachments, withAttachments } from '@pimote/shared';
  import type { BashResponseData, ChatDelivery, CommandInfo, PimoteConversationSurfaceCommand, PimoteTreeNode, PromptResponseData } from '@pimote/shared';
  import { watchQuoteFreshness } from '#lib/change-history/quote-freshness.svelte.js';
  import { DraftFiles } from '#lib/draft-files.svelte.js';
  import FileTray from './FileTray.svelte';
  import ComposerTools from './ComposerTools.svelte';
  import ComposerUsage from './ComposerUsage.svelte';
  import CallButton from './CallButton.svelte';
  import HandoffDialog, { type HandoffDialogPayload } from './HandoffDialog.svelte';
  import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
  import ReplyChips from '#lib/rich/interactive/ReplyChips.svelte';
  import { decodeReply, encodeReply, replyPreview } from '#lib/rich/interactive/replies.js';
  import type { ReplyChip, ShowPassage } from '#lib/rich/interactive/replies.js';
  import X from '@lucide/svelte/icons/x';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';

  let { draft = false, beforeComposer, showPassage }: { draft?: boolean; beforeComposer?: Snippet; showPassage?: ShowPassage } = $props();
  let replies = $state<ReplyChips>();
  let inputText = $state('');
  let mirror: HTMLDivElement | undefined = $state();
  let conversationQuery = $state('');
  let chips = $state.raw<ReplyChip[]>([]);
  let removedQuote = $state.raw<{ chip: ReplyChip; index: number }>();
  let recalledFiles = $state.raw<FileAttachment[]>([]);
  const draftMessage = $derived(withAttachments(encodeReply(chips, inputText), recalledFiles));
  let messageTextareaEl: HTMLTextAreaElement | undefined = $state();
  let bashTextareaEl: HTMLTextAreaElement | undefined = $state();
  let autocompleteRef: CommandAutocomplete | undefined = $state();
  const uiQueue = getExtensionUiQueue();
  let lastViewedConversationId: string | null | undefined;
  let lastViewedSurfaceKey: string | null | undefined;
  let conversationBeforePending: string | null = null;
  let pendingFocusOrigin: Element | null = null;
  const typingActivity = { conversationId: undefined as string | undefined };

  // Image attachment state
  let stagedImages = $state<string[]>([]);
  let dragOver = $state(false);

  const activeChild = $derived(conversationRegistry.viewedSubagentAttachment);
  const conversation = $derived(conversationRegistry.viewedConversation);
  const rootConversationId = $derived(conversationRegistry.viewedConversationId);
  // On reload the route can select the root before its draft has been hydrated.
  const activeSurfaceKey = $derived(conversation?.conversationId ?? '');
  const policy = $derived(
    composerPolicy({
      conversation,
      rootConversationId,
      child: !!activeChild,
      connected: connection.ready,
      commands: commandStore.getCommands(activeSurfaceKey),
      recapEligible: recapDialog.isEligible(conversation?.conversationId ?? null),
    }),
  );
  const { noConversation, canCancel, recallsQueue } = $derived(policy);
  const acceptsImages = $derived(conversation?.archived || policy.acceptsImages);
  const { supportsFileReferences, supportsNativeCommands, offersSlashSuggestions } = $derived(policy);
  const durable = $derived(conversation?.durable);
  const team = $derived(Boolean(conversation?.team));
  const textOnly = $derived(team ? 'Team boards only accept text.' : 'Agents only accept text.');
  const recalledImages = $derived(conversation?.chatDraftImages ?? []);
  const draftImages = $derived(acceptsImages ? [...recalledImages, ...stagedImages] : []);
  const files = $derived(conversation?.draftFiles);
  const attachmentCount = $derived(draftImages.length + recalledFiles.length + (files?.items.length ?? 0));
  const isCommand = $derived(policy.isCommand(inputText));
  const commandWithAnswers = $derived(chips.length > 0 && isCommand);
  const commandWithFiles = $derived(!!(recalledFiles.length || files?.items.length) && isCommand);
  const unsupportedImage = $derived(!acceptsImages && files?.items.some((item) => item.image));
  const quotes = watchQuoteFreshness(
    () => (activeChild ? undefined : conversation?.conversationId),
    () => chips,
    () => !!conversation?.archived,
  );
  let preparingDraft = $state.raw<ReplyChip[]>();
  const missingComment = $derived(chips.some((chip) => chip.diff && !chip.body.trim()));
  const quoteBlocked = $derived(preparingDraft === chips || missingComment || (quotes.state !== 'none' && quotes.state !== 'deferred' && quotes.state !== 'fresh'));
  const hasContent = $derived(draftMessage.trim().length > 0 || attachmentCount > 0);
  const imageOnlySteer = $derived(!policy.acceptsImageOnly && !draftMessage.trim() && !files?.items.some((item) => !item.image));
  const isBangCommand = $derived(!chips.length && policy.isBangCommand(inputText));
  const argumentHint = $derived(policy.argumentHint(inputText));
  const choices = $derived(
    !activeChild && conversationDirectory.conversationId === activeSurfaceKey
      ? mentionChoices(conversationDirectory, 'human', team).filter(({ member }) => member.kind !== 'human' || member.id !== userIdentity.connectionName)
      : [],
  );
  const suggestions = $derived(choices.filter(({ scope }) => scope !== 'explicit'));
  const members = $derived(choices.map(({ member }) => member));
  const mentionEnabled = $derived(members.length > 0 && !isBangCommand && !inputText.trimStart().startsWith('/'));
  const editor = $derived(projectReferences(inputText, mentionEnabled ? members : []));
  const directed = $derived(
    editor.mentions.length > 0 &&
      !editor.mentions.some(({ member }) => member.kind === 'coding' || (member.kind === 'agent' && connection.publicConversationId(member.id) === activeSurfaceKey)),
  );
  const previousRecipients = $derived(
    team
      ? (conversation?.messages.findLast((post) => post.teamRecipients && !post.implicitTeamHandles && post.username === userIdentity.connectionName)?.teamRecipients ??
          conversationDirectory.teamRecipients)
      : [],
  );
  const teamAddress = $derived.by(() => {
    if (!team || !members.length) return '';
    const targets = editor.mentions.length ? editor.mentions.map(({ member }) => member) : previousRecipients;
    return members
      .filter((member) => targets.some(({ kind, id }) => member.kind === kind && member.id === id))
      .map((member) => '@' + member.handle)
      .join(' ');
  });
  const deliveries = $derived(policy.deliveries(inputText, directed));
  const canSend = $derived(directed ? policy.canPost : policy.canSend);
  let resuming = $state<string>();
  let restore = $state.raw<{ task: Pick<TaskWorkspace, 'id' | 'primary' | 'name'>; resolve: (path?: string) => void }>();
  const canSubmit = $derived(
    canSend &&
      resuming !== activeSurfaceKey &&
      (!conversation?.archived || conversation.transcriptLoaded) &&
      hasContent &&
      !imageOnlySteer &&
      !unsupportedImage &&
      !commandWithAnswers &&
      !commandWithFiles &&
      !quoteBlocked &&
      !files?.busy &&
      !files?.tooLarge,
  );
  let blockedReply = $state<{ conversationId: string; command: string }>();
  let chatFailure = $state<{ conversationId: string; message: string }>();
  let handoffState = $state<{
    conversationId: string;
    initialPrompt: string;
    initialHarnessId?: string;
    initialProvider?: string;
    initialModelId?: string;
    currentWorkspacePath: string;
    previousDraft: string;
  } | null>(null);
  const handoffWorkspaces = $derived.by(() => {
    const list: Array<{ path: string; name: string }> = [];
    const seen = new SvelteSet<string>();
    for (const ws of workspaceStore.workspaces) {
      if (ws.archived || ws.missing || ws.nature === 'agent' || connection.managerLabel(ws.path) || seen.has(ws.path)) continue;
      seen.add(ws.path);
      list.push({ path: ws.path, name: ws.name });
    }
    for (const conversation of conversationRegistry.activeConversations) {
      if (conversation.durable || !conversation.workspacePath || connection.managerLabel(conversation.workspacePath) || seen.has(conversation.workspacePath)) continue;
      seen.add(conversation.workspacePath);
      list.push({ path: conversation.workspacePath, name: conversation.workspaceName });
    }
    return list;
  });
  const textareaEl = $derived(isBangCommand ? bashTextareaEl : messageTextareaEl);

  // Autocomplete state
  let autocompleteVisible = $state(false);
  let autocompleteMode: 'command' | 'args' | 'fileRefs' | 'conversations' | 'mentions' = $state('command');
  let suggestMentions = $state(false);
  let selectedCommand: CommandInfo | null = $state(null);
  let fileRefPrefix: string | null = $state(null);
  const showAutocomplete = $derived.by(() => {
    if (!autocompleteVisible) return false;
    if (autocompleteMode === 'conversations') return !durable;
    if (autocompleteMode === 'mentions') return mentionEnabled;
    if (autocompleteMode === 'fileRefs') return supportsFileReferences;
    if (autocompleteMode === 'args') return supportsNativeCommands;
    return offersSlashSuggestions;
  });

  // Prompt history recall (Up/Down). historyStash holds the composer text from
  // before navigation started; null means history mode is inactive.
  let historyStash: string | null = $state(null);

  // Oldest → newest recall entries: queued steering messages (pending, not yet
  // in the transcript) followed by the surface's transcript user messages.
  // Consecutive duplicates collapse so arrowing through repeated sends works.
  const historyEntries = $derived.by(() => {
    const queued = recallsQueue ? (conversation?.pendingSteeringMessages ?? []) : [];
    const transcript: string[] = [];
    for (const message of conversation?.messages ?? []) {
      if (message.role !== 'user' || (message.author && message.author.kind !== 'human')) continue;
      const username = message.author?.id ?? message.username;
      if (username && username !== userIdentity.connectionName) continue;
      const text = message.content
        .filter((content) => content.type === 'text' && content.text)
        .map((content) => content.text!)
        .join('\n\n');
      if (text.trim().length > 0) transcript.push(text);
    }
    const combined = [...queued, ...transcript];
    return combined.filter((text, index) => index === 0 || text !== combined[index - 1]);
  });

  // Non-null while history recall holds the composer; `older` gates the up
  // chevron (false only when parked on the oldest entry). A down chevron
  // always shows in history mode: newer entries or the stashed draft sit below.
  const historyNavigation = $derived.by(() => {
    if (historyStash === null) return null;
    return { older: historyEntries.lastIndexOf(draftMessage) !== 0 };
  });

  function publishTyping(conversationId: string, typing: boolean): void {
    if (!connection.ready) return;
    void conversationRegistry.sendSurfaceCommand(conversationId, { type: 'set_chat_typing', typing }).catch(() => undefined);
  }

  function clearTyping(conversationId = typingActivity.conversationId): void {
    if (!conversationId || typingActivity.conversationId !== conversationId) return;
    typingActivity.conversationId = undefined;
    publishTyping(conversationId, false);
  }

  function recordDraftEdit(): void {
    if (!policy.publishesTyping || !conversation || draftMessage === getSurfaceDraft()) return;
    if (!draftMessage.trim()) {
      clearTyping();
      return;
    }
    typingActivity.conversationId = conversation.conversationId;
    publishTyping(conversation.conversationId, true);
  }

  $effect(() => {
    const surfaceKey = activeSurfaceKey;
    return () =>
      untrack(() => {
        clearTyping(surfaceKey);
        restore?.resolve();
      });
  });

  function setSurfaceDraft(text: string): void {
    if (!text.trim()) clearTyping();
    if (conversation) conversationRegistry.setDraftText(conversation.conversationId, text, { notify: false });
  }

  function getSurfaceDraft(): string {
    return conversation?.draftText ?? '';
  }

  function loadDraft(message: string) {
    removedQuote = undefined;
    const attached = splitAttachments(message);
    recalledFiles = attached.files;
    const decoded = decodeReply(attached.text);
    inputText = decoded.text;
    chips = decoded.chips;
  }

  const autocompleteQuery = $derived.by(() => {
    if (!autocompleteVisible) return '';
    if (autocompleteMode === 'conversations') return conversationQuery;
    if (autocompleteMode === 'fileRefs' || autocompleteMode === 'mentions') return fileRefPrefix ?? '';
    const text = inputText;
    if (!text.startsWith('/')) return '';
    const afterSlash = text.slice(1);
    const spaceIndex = afterSlash.indexOf(' ');
    if (autocompleteMode === 'command') {
      // Command name is everything between / and first space (or end)
      return spaceIndex === -1 ? afterSlash : afterSlash.slice(0, spaceIndex);
    }
    // Args mode — query is everything after first space
    return spaceIndex === -1 ? '' : afterSlash.slice(spaceIndex + 1);
  });

  // Restore draft text when switching conversations.
  // Tracks viewedConversationId; reads draftText untracked so keystrokes don't re-trigger.
  $effect(() => {
    const conversationId = conversationRegistry.viewedConversationId;
    const surfaceKey = activeSurfaceKey;
    const previousId = lastViewedConversationId;
    const previousSurfaceKey = lastViewedSurfaceKey;
    lastViewedConversationId = conversationId;
    lastViewedSurfaceKey = surfaceKey;
    loadDraft(untrack(() => getSurfaceDraft()));
    stagedImages = [];
    dragOver = false;
    autocompleteVisible = false;
    selectedCommand = null;
    fileRefPrefix = null;
    historyStash = null;
    tick().then(() => autoResize());

    if (previousSurfaceKey !== surfaceKey && untrack(isMobileViewport)) {
      messageTextareaEl?.blur();
      bashTextareaEl?.blur();
    }
    if (!conversationId) return;
    if (conversationId.startsWith('pending-')) {
      if (!previousId?.startsWith('pending-')) conversationBeforePending = previousId ?? null;
      pendingFocusOrigin = document.activeElement;
      focusOnConversationOpen(conversationId, pendingFocusOrigin);
      return;
    }

    if (previousId === conversationId && previousSurfaceKey !== surfaceKey) {
      focusOnConversationOpen(surfaceKey, document.activeElement);
    } else if (previousId == null) {
      if (document.activeElement === document.body) focusOnConversationOpen(conversationId, document.activeElement);
    } else if (untrack(() => !!conversationRegistry.conversations[previousId])) {
      focusOnConversationOpen(conversationId, document.activeElement);
    } else if (previousId.startsWith('pending-') && conversationId !== conversationBeforePending) {
      focusOnConversationOpen(conversationId, pendingFocusOrigin);
    } else if (document.activeElement === document.body && !previousId.startsWith('pending-')) {
      focusOnConversationOpen(conversationId, document.body);
    }
  });

  // Initialize from the singleton's current seq: the request store outlives
  // this component, so a fresh mount must only react to requests arriving
  // after mount, never replay a stale one (which would refill the composer
  // with old text).
  let lastSeq = editorTextRequest.seq;
  $effect(() => {
    const { conversationId, text, seq } = editorTextRequest;
    if (seq !== lastSeq) {
      lastSeq = seq;
      if (conversationId === conversation?.conversationId) {
        if (!text.trim()) clearTyping(conversationId);
        loadDraft(text);
        tick().then(() => autoResize());
      }
    }
  });

  function observeComposer(node: HTMLElement) {
    if (typeof ResizeObserver === 'undefined') return;
    let width = 0;
    const observer = new ResizeObserver(() => {
      if (isMobileViewport()) return;
      if (node.clientWidth !== width) {
        width = node.clientWidth;
        autoResize();
      }
      node.style.setProperty('--completion-space', `${Math.max(64, node.getBoundingClientRect().top - 12)}px`);
    });
    observer.observe(node);
    observer.observe(document.documentElement);
    return { destroy: () => observer.disconnect() };
  }

  function syncMirror() {
    if (!mirror || !messageTextareaEl) return;
    // Preserve fractional widths unless a desktop scrollbar occupies space.
    const scrollbar = isMobileViewport() ? 0 : messageTextareaEl.offsetWidth - messageTextareaEl.clientWidth;
    mirror.style.width = scrollbar ? `calc(100% - ${scrollbar}px)` : '';
    mirror.scrollTop = messageTextareaEl.scrollTop;
  }

  $effect(syncMirror);

  function autoResize() {
    if (!textareaEl) return;
    textareaEl.style.overflow = 'hidden';
    textareaEl.style.height = 'auto';
    // scrollHeight excludes the mobile border, but the textarea uses border-box.
    const height = textareaEl.scrollHeight + (textareaEl.offsetHeight - textareaEl.clientHeight);
    textareaEl.style.height = `${Math.min(height, 200)}px`;
    textareaEl.style.overflow = height > 200 ? 'auto' : 'hidden';
    syncMirror();
  }

  function removeImage(index: number) {
    if (conversation && index < recalledImages.length) {
      conversation.chatDraftImages = recalledImages.filter((_, i) => i !== index);
    } else {
      stagedImages = stagedImages.filter((_, i) => i !== index - recalledImages.length);
    }
  }

  async function resolveImageRefs(images: string[]): Promise<string[]> {
    const uploaded = await uploadImages(images.filter((image) => image.startsWith('data:')));
    let index = 0;
    return images.map((image) => (image.startsWith('data:') ? uploaded[index++] : image));
  }

  function copyReferences(e: ClipboardEvent) {
    const field = messageTextareaEl;
    if (!field || !editor.hasReferences || !e.clipboardData) return;
    const { selectionStart: start, selectionEnd: end } = field;
    if (start === end) return;
    e.clipboardData.setData('text/plain', editor.slice(start, end));
    e.preventDefault();
    if (e.type === 'cut') {
      field.setRangeText('', start, end, 'start');
      editMessage(field);
    }
  }

  function deleteReference(event: InputEvent & { currentTarget: HTMLTextAreaElement }) {
    if (!editor.hasReferences || event.isComposing || !event.cancelable) return;
    const field = event.currentTarget;
    if (field.selectionStart !== field.selectionEnd) return;
    const backward = event.inputType === 'deleteContentBackward';
    if (!backward && event.inputType !== 'deleteContentForward') return;
    const part = editor.parts.find((p) => p.id && p.start + (backward ? p.text.length : 0) === field.selectionStart);
    if (!part) return;
    event.preventDefault();
    field.setRangeText('', part.start, part.start + part.text.length, 'start');
    editMessage(field);
  }

  function editMessage(field: HTMLTextAreaElement, event?: Event) {
    const caret = field.selectionStart;
    const value = field.value;
    inputText = editor.edit(value, caret);
    if (editor.text !== value) {
      const position = caret + editor.text.length - value.length;
      field.value = editor.text;
      field.setSelectionRange(position, position);
    }
    handleInput(event);
  }

  function handlePaste(e: ClipboardEvent) {
    if (durable) {
      if (e.clipboardData?.files.length) chatFailure = { conversationId: activeSurfaceKey, message: textOnly };
      return;
    }
    if (textareaEl) files?.paste(e, textareaEl);
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    dragOver = false;
    if (!canSend) return;
    if (e.dataTransfer?.files.length) {
      if (durable) chatFailure = { conversationId: activeSurfaceKey, message: textOnly };
      else files?.add(e.dataTransfer.files);
    }
  }

  function handleDragOver(e: DragEvent) {
    e.preventDefault();
    if (canSend && !durable) dragOver = true;
  }

  function handleDragLeave(e: DragEvent) {
    // Only clear when actually leaving the drop zone, not when entering a child element
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    if (e.clientX <= rect.left || e.clientX >= rect.right || e.clientY <= rect.top || e.clientY >= rect.bottom) {
      dragOver = false;
    }
  }

  function mentionPrefix(before: string) {
    return /(?:^|\s)(@[\p{L}\p{N}_.-]*)$/u.exec(before)?.[1];
  }

  function updateAutocomplete() {
    suggestMentions = false;
    if (!textareaEl) {
      autocompleteVisible = false;
      selectedCommand = null;
      fileRefPrefix = null;
      return;
    }

    // All inline completions are relative to the caret, not the end of the draft.
    const textBeforeCursor = isBangCommand ? inputText.slice(0, textareaEl.selectionStart) : editor.slice(0, textareaEl.selectionStart);
    const reference = !durable && !isBangCommand && /(?:^|\s)#([\p{L}\p{N}_~-]*)$/u.exec(textBeforeCursor);
    if (reference) {
      autocompleteVisible = true;
      autocompleteMode = 'conversations';
      conversationQuery = reference[1];
      selectedCommand = null;
      return;
    }
    const at = extractFileRefPrefix(textBeforeCursor);
    suggestMentions = mentionEnabled && !!at && at === mentionPrefix(textBeforeCursor);
    if (at !== null && (supportsFileReferences || suggestMentions)) {
      autocompleteVisible = true;
      autocompleteMode = supportsFileReferences ? 'fileRefs' : 'mentions';
      fileRefPrefix = at;
      selectedCommand = null;
      return;
    }
    fileRefPrefix = null;

    if (durable || !inputText.startsWith('/')) {
      autocompleteVisible = false;
      selectedCommand = null;
      return;
    }

    const cursorPos = textareaEl.selectionStart;
    const afterSlash = inputText.slice(1);
    const spaceIndex = afterSlash.indexOf(' ');
    const commandEnd = spaceIndex === -1 ? afterSlash.length : spaceIndex;

    if (cursorPos <= commandEnd + 1) {
      // Cursor is within the command-name part (between / and first space)
      if (!autocompleteVisible) selectedCommand = null;
      autocompleteVisible = true;
      autocompleteMode = 'command';
    } else if (supportsNativeCommands && selectedCommand?.hasArgCompletions) {
      autocompleteVisible = true;
      autocompleteMode = 'args';
    } else {
      autocompleteVisible = false;
      selectedCommand = null;
    }
  }

  // Svelte's textarea typings omit Safari's non-standard autocorrect attr.
  // Both editing hosts are initialized before either can receive focus.
  $effect(() => {
    bashTextareaEl?.setAttribute('autocorrect', 'off');
    messageTextareaEl?.removeAttribute('autocorrect');
  });

  function focusTextarea() {
    textareaEl?.focus({ preventScroll: true });
  }

  function focusOnConversationOpen(conversationId: string, origin: Element | null) {
    if (untrack(isMobileViewport)) return;
    const focused = document.activeElement;
    if (focused !== document.body && focused !== origin) return;

    void tick().then(() => {
      if (
        (conversationRegistry.viewedConversationId !== conversationId && activeSurfaceKey !== conversationId) ||
        isMobileViewport() ||
        uiQueue.hasRequestForConversation(conversationId) ||
        branchTreeStore.state.open ||
        loginStore.state.flow !== 'idle' ||
        document.querySelector('[role="dialog"][aria-modal="true"]:not([data-state="closed"]), [role="alertdialog"][aria-modal="true"]:not([data-state="closed"]), dialog[open]')
      )
        return;
      if (document.activeElement !== document.body && document.activeElement !== focused) return;
      const action = !conversationId.startsWith('pending-') ? document.getElementById(completionActionId(conversationId)) : null;
      (action ?? textareaEl)?.focus({ preventScroll: true });
    });
  }

  function captureTextareaFocus() {
    const focused = document.activeElement;
    if (focused !== messageTextareaEl && focused !== bashTextareaEl) return null;
    const element = focused as HTMLTextAreaElement;
    return {
      element,
      cursorPosition: element.selectionStart,
    };
  }

  function restoreTextareaFocus(snapshot: ReturnType<typeof captureTextareaFocus>) {
    if (!snapshot) return;
    void tick().then(() => {
      if (!textareaEl || textareaEl === snapshot.element || document.activeElement !== snapshot.element) return;
      focusTextarea();
      const position = Math.min(snapshot.cursorPosition, textareaEl.value.length);
      textareaEl.selectionStart = textareaEl.selectionEnd = position;
      autoResize();
    });
  }

  function handleInput(e?: Event) {
    // Editing exits history recall; the edited text wins over the stash.
    historyStash = null;
    // When / is typed as the first char with existing text after it, insert a space separator
    if (offersSlashSuggestions && e && textareaEl) {
      const ie = e as InputEvent;
      if (ie.inputType === 'insertText' && ie.data === '/' && textareaEl.selectionStart === 1 && inputText.length > 1 && inputText[1] !== ' ') {
        inputText = '/ ' + inputText.slice(1);
        tick().then(() => {
          textareaEl!.selectionStart = textareaEl!.selectionEnd = 1;
        });
      }
    }

    recordDraftEdit();
    setSurfaceDraft(draftMessage);
    updateAutocomplete();
    autoResize();
    restoreTextareaFocus(captureTextareaFocus());
  }

  function openDispatchedTree(conversationId: string, data: unknown): boolean {
    const result = data as { tree?: PimoteTreeNode[]; currentLeafId?: string | null } | undefined;
    if (!result?.tree) return false;
    void branchTreeStore.open(conversationId, { tree: result.tree, currentLeafId: result.currentLeafId ?? null });
    return true;
  }

  beforeNavigate(({ to }) => {
    if (to?.route.id !== '/change-history/[conversationId]/[historyId]' || !conversation || !stagedImages.length) return;
    conversation.chatDraftImages = draftImages;
    stagedImages = [];
  });

  async function sendMessage(requestedDelivery: ChatDelivery = deliveries[0]) {
    if (!canSubmit) return;
    if (!deliveries.includes(requestedDelivery)) return;
    const draftText = encodeReply(chips, inputText.trim());
    const origin = conversation;
    if (!origin) return;
    const conversationId = origin.conversationId;
    if (origin.durable && (attachmentCount || /^\/(new|recap|compact|tree|login|logout|handoff)(?:\s|$)/.test(draftText))) {
      chatFailure = {
        conversationId,
        message: attachmentCount ? textOnly : team ? 'Slash commands are not available on Team boards.' : 'Slash commands are not available in Agent conversations.',
      };
      return;
    }
    chatFailure = undefined;
    if (!chips.length && decodeReply(draftText).chips.some((chip) => chip.diff)) {
      loadDraft(withAttachments(draftText, recalledFiles));
      setSurfaceDraft(draftMessage);
      settleComposerText(inputText);
      return;
    }

    if (origin.archived) {
      const text = draftMessage;
      const items = origin.draftFiles.items;
      const visit = conversationRegistry.viewVersion;
      const unchanged = () =>
        textareaEl?.isConnected && activeSurfaceKey === conversationId && conversationRegistry.viewVersion === visit && draftMessage === text && files?.items === items;
      resuming = conversationId;
      try {
        if (origin.archivedTask) {
          const task = origin.archivedTask;
          const path = await new Promise<string | undefined>((resolve) => {
            restore = { task, resolve };
          });
          restore = undefined;
          if (!path || !unchanged()) return;
          const entry = conversationRegistry.conversations[conversationId];
          entry.archivedTask = undefined;
          conversationRegistry.setConversationWorkspace(conversationId, path);
        }
        await resumeArchivedConversation(conversationId);
        await tick();
        if (unchanged()) await quotes.initialCheck;
      } catch (error) {
        chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not resume the conversation.' };
        return;
      } finally {
        if (resuming === conversationId) resuming = undefined;
      }
      // A live restore replaces the registry entry and its capabilities. Re-evaluate
      // delivery and attachments against the live surface, never the archived one.
      if (unchanged() && !conversation?.archived) await sendMessage(requestedDelivery);
      return;
    }

    // Upload first so the freshness check runs immediately before dispatch. Keep
    // the composer intact until the exact draft we checked is ready to send.
    const submittedFiles = origin.draftFiles;
    const items = submittedFiles.items;
    let prepared: { message: string; images: string[] } | undefined;
    let checkedImages: string[] | undefined;
    if (quotes.state === 'fresh' || items.length) {
      const attached = chips;
      const draft = draftMessage;
      const savedDraft = origin.draftText;
      const images = draftImages;
      const unchanged = () =>
        textareaEl?.isConnected &&
        canSend &&
        conversation === origin &&
        origin.draftText === savedDraft &&
        chips === attached &&
        draftMessage === draft &&
        draftImages === images &&
        submittedFiles.items === items &&
        !unsupportedImage &&
        !imageOnlySteer &&
        !commandWithAnswers &&
        !commandWithFiles &&
        deliveries.includes(requestedDelivery);
      preparingDraft = attached;
      chatFailure = undefined;
      try {
        if (items.length) {
          submittedFiles.retryDelivery = requestedDelivery;
          prepared = await submittedFiles.prepare(draftText, rootConversationId ?? undefined, recalledFiles);
          if (!prepared || !unchanged()) return;
        }
        checkedImages = images.length ? await resolveImageRefs(images) : [];
        if (prepared) checkedImages.push(...prepared.images);
        if (!unchanged()) return;
        if (quotes.state !== 'none' && (!(await quotes.check()) || !unchanged() || quotes.state !== 'fresh')) return;
      } catch (error) {
        if (unchanged()) chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not upload images' };
        return;
      } finally {
        if (preparingDraft === attached) preparingDraft = undefined;
      }
    }
    if ((checkedImages ?? draftImages).length && editor.mentions.some(({ member }) => member.kind === 'agent' && connection.publicConversationId(member.id) !== activeSurfaceKey)) {
      chatFailure = { conversationId, message: 'Guest Agents cannot receive images. Remove the image or send it to the coding agent.' };
      return;
    }
    const text = prepared?.message ?? withAttachments(draftText, recalledFiles);
    historyStash = null;
    const submittedOpenReply = origin.draftOpenReply;
    const focusSnapshot = captureTextareaFocus();
    const send = (command: PimoteConversationSurfaceCommand) => conversationRegistry.sendSurfaceCommand(conversationId, command);
    const followUp = origin.durable ? !origin.team && !directed : !activeChild && !isCommand && requestedDelivery !== 'nextTurn';
    const completion = followUp ? doneRevision(origin) : undefined;
    const plan = policy.submission(text, requestedDelivery, directed);
    const isCurrent = () => conversationRegistry.viewedConversation?.conversationId === conversationId;

    function clearSubmittedComposer(preserveImages = false): void {
      clearTyping(conversationId);
      conversationRegistry.setDraftText(conversationId, '', { notify: false });
      const state = conversationRegistry.getConversationState(conversationId);
      if (state && completion) state.submittedDoneRevision = completion;
      if (state && !preserveImages) {
        delete state.chatDraftImages;
        if (items.length) state.draftFiles = new DraftFiles();
      }
      if (!isCurrent()) return;
      loadDraft('');
      autocompleteVisible = false;
      selectedCommand = null;
      fileRefPrefix = null;
      if (!preserveImages) stagedImages = [];
      if (messageTextareaEl) messageTextareaEl.style.height = 'auto';
      if (bashTextareaEl) bashTextareaEl.style.height = 'auto';
      restoreTextareaFocus(focusSnapshot);
    }

    function restoreSubmittedComposer(draft: string, images: string[], clientMessageId?: string, preserveImages = false): void {
      const conversation = conversationRegistry.getConversationState(conversationId);
      if (conversation && completion && conversation.submittedDoneRevision === completion) delete conversation.submittedDoneRevision;
      if (!conversation || conversation.draftText !== '' || conversation.draftFiles.items.length) return;
      if (clientMessageId && conversation.optimisticEntries.some((entry) => entry.clientMessageId !== clientMessageId)) return;
      const retainedImages = preserveImages && draftImages.length === images.length && draftImages.every((image, index) => image === images[index]);
      if (isCurrent() && (draftMessage !== '' || (!preserveImages && draftImages.length > 0) || (preserveImages && !retainedImages))) return;
      if (items.length) conversation.draftFiles = submittedFiles;
      if (!preserveImages) conversation.chatDraftImages = images.filter((image) => !image.startsWith('data:'));
      conversationRegistry.setDraftText(conversationId, draft);
      conversationRegistry.setDraftOpenReply(conversationId, submittedOpenReply);
      if (!isCurrent()) return;
      loadDraft(draft);
      if (!preserveImages) stagedImages = images.filter((image) => image.startsWith('data:'));
      tick().then(() => autoResize());
    }

    if (plan.kind === 'bash') {
      const id = crypto.randomUUID();
      const { command, excludeFromContext } = plan;
      conversationRegistry.startBash(conversationId, { id, command, excludeFromContext });
      clearSubmittedComposer(true);
      try {
        const response = await send({ type: 'bash', id, command, excludeFromContext });
        const data = response.data as BashResponseData | undefined;
        if (response.success && data?.result) conversationRegistry.completeBash(conversationId, id, data.result);
        else conversationRegistry.failBash(conversationId, id, response.error ?? 'Bash command failed');
      } catch (error) {
        if (isConnectionLossError(error)) {
          console.warn('Bash command outcome unknown after connection loss; awaiting reconnect:', error);
        } else {
          conversationRegistry.failBash(conversationId, id, error instanceof Error ? error.message : String(error));
          console.error('Failed to send bash command:', error);
        }
      }
      return;
    }

    if (plan.kind === 'recap') {
      const remainingDraft = inputText.trimStart().slice('/recap'.length).replace(/^\s/, '');
      clearSubmittedComposer(true);
      if (remainingDraft.trim()) {
        inputText = remainingDraft;
        setSurfaceDraft(remainingDraft);
        settleComposerText(remainingDraft);
      }
      recapDialog.request(conversationId);
      return;
    }

    if (plan.kind === 'new') {
      clearSubmittedComposer();
      void replaceConversationWithFresh(conversationId);
      return;
    }

    if (plan.kind === 'login') {
      void loginStore.open();
      clearSubmittedComposer();
      return;
    }

    if (plan.kind === 'compact') {
      const previousSummaryId = origin.messages.find((message) => message.role === 'compactionSummary')?.entryId;
      const submittedDraft = draftMessage;
      const submittedImages = [...draftImages];
      clearSubmittedComposer(true);
      chatFailure = undefined;
      try {
        await compactConversation(origin, plan.customInstructions);
      } catch (error) {
        if (!connection.ready && isConnectionLossError(error)) {
          const conversation = conversationRegistry.getConversationState(conversationId);
          if (conversation && !conversation.draftText) {
            conversation.interruptedCompact = { text: submittedDraft, previousSummaryId };
          }
          return;
        }
        chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not compact conversation.' };
        restoreSubmittedComposer(submittedDraft, submittedImages, undefined, true);
      }
      return;
    }

    if (plan.kind === 'handoff') {
      const submittedDraft = draftMessage;
      clearSubmittedComposer(true);
      chatFailure = undefined;
      handoffState = {
        conversationId,
        initialPrompt: plan.prompt ?? '',
        initialHarnessId: origin.harnessId ?? 'pi',
        initialProvider: origin.model?.provider,
        initialModelId: origin.model?.id,
        currentWorkspacePath: origin.workspacePath,
        previousDraft: submittedDraft,
      };
      if (workspaceStore.workspaces.length === 0 && connection.status === 'connected') {
        void workspaceStore.ensureLoaded().catch(() => {});
      }
      return;
    }

    const { delivery: chatDelivery, canUseTree } = plan;
    const submit = (images: string[], clientMessageId?: string) => {
      const input = { message: text, ...(images.length ? { images } : {}), ...(clientMessageId ? { clientMessageId } : {}) };
      return chatDelivery ? send({ type: 'submit_chat_message', ...input, delivery: chatDelivery }) : send({ type: 'prompt', ...input });
    };

    if (plan.kind === 'chat') {
      const submittedDraft = draftMessage;
      const submittedImages = [...draftImages];
      const { preserveImages } = plan;
      chatFailure = undefined;
      clearSubmittedComposer(preserveImages);
      try {
        const images = preserveImages ? [] : (checkedImages ?? (await resolveImageRefs(submittedImages)));
        const response = await submit(images, crypto.randomUUID());
        if (!response.success) throw new Error(response.error ?? 'Could not send message');
        if (canUseTree) openDispatchedTree(conversationId, response.data);
      } catch (error) {
        restoreSubmittedComposer(submittedDraft, submittedImages, undefined, preserveImages);
        chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not send message' };
      }
      return;
    }

    if (plan.kind === 'steer') {
      const submittedDraft = draftMessage;
      const submittedImages = [...draftImages];
      const { showPill, isNativeSlashCommand } = plan;
      if (showPill) origin.pendingSteeringMessages.push(text);
      clearSubmittedComposer(isNativeSlashCommand);
      const dropPill = () => {
        const pending = conversationRegistry.getConversationState(conversationId)?.pendingSteeringMessages;
        const index = showPill && pending ? pending.lastIndexOf(text) : -1;
        if (index !== -1) pending!.splice(index, 1);
      };
      try {
        const imageRefs = isNativeSlashCommand ? [] : (checkedImages ?? (submittedImages.length > 0 ? await resolveImageRefs(submittedImages) : []));
        const response = await submit(imageRefs, origin.durable ? crypto.randomUUID() : undefined);
        if (!response.success) {
          dropPill();
          restoreSubmittedComposer(submittedDraft, submittedImages, undefined, isNativeSlashCommand);
          chatFailure = { conversationId, message: response.error || 'Could not send message' };
        } else {
          const openedTree = canUseTree && openDispatchedTree(conversationId, response.data);
          if (!openedTree && (response.data as PromptResponseData | undefined)?.outcome !== 'queued') dropPill();
        }
      } catch (error) {
        dropPill();
        restoreSubmittedComposer(submittedDraft, submittedImages, undefined, isNativeSlashCommand);
        chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not steer' };
      }
      return;
    }

    const submittedDraft = draftMessage;
    const submittedImages = [...draftImages];
    const clientMessageId = plan.optimistic ? crypto.randomUUID() : undefined;
    chatFailure = undefined;
    if (clientMessageId) conversationRegistry.addOptimisticUserMessage(conversationId, text, clientMessageId, [...submittedImages, ...(prepared?.images ?? [])]);
    clearSubmittedComposer();
    const dropOptimistic = () => {
      if (clientMessageId) conversationRegistry.dropOptimisticUserMessage(conversationId, clientMessageId);
    };
    try {
      const imageRefs = checkedImages ?? (submittedImages.length > 0 ? await resolveImageRefs(submittedImages) : []);
      const response = await submit(imageRefs, clientMessageId);
      if (!response.success) {
        dropOptimistic();
        restoreSubmittedComposer(submittedDraft, submittedImages, clientMessageId);
        chatFailure = { conversationId, message: response.error || 'Could not send message' };
      } else {
        const openedTree = canUseTree && openDispatchedTree(conversationId, response.data);
        if (!openedTree && clientMessageId && (response.data as PromptResponseData | undefined)?.outcome !== 'started') dropOptimistic();
      }
    } catch (error) {
      dropOptimistic();
      restoreSubmittedComposer(submittedDraft, submittedImages, clientMessageId);
      chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not send message' };
    }
  }

  function handleAbort() {
    if (canCancel && conversation) void abortConversation(conversation.conversationId);
  }

  function cancelHandoff() {
    const pending = handoffState;
    handoffState = null;
    if (pending) {
      const currentConversation = conversationRegistry.getConversationState(pending.conversationId);
      if (currentConversation && currentConversation.draftText === '') {
        conversationRegistry.setDraftText(pending.conversationId, pending.previousDraft);
      }
    }
  }

  async function confirmHandoff(payload: HandoffDialogPayload) {
    const pending = handoffState;
    if (!pending) return;
    handoffState = null;
    const { conversationId } = pending;
    try {
      const response = await connection.send({
        type: 'handoff',
        conversationId,
        prompt: payload.prompt,
        ...(payload.harnessId ? { harnessId: payload.harnessId } : {}),
        ...(payload.provider ? { provider: payload.provider } : {}),
        ...(payload.modelId ? { modelId: payload.modelId } : {}),
        ...(payload.workspacePath ? { workspacePath: payload.workspacePath } : {}),
      });
      if (!response.success) throw new Error(response.error ?? 'Could not hand off conversation.');
    } catch (error) {
      // The server may already be sending the brief. Let reconnect reconcile the queue.
      if (isConnectionLossError(error)) return;
      chatFailure = { conversationId, message: error instanceof Error ? error.message : 'Could not hand off conversation.' };
    }
  }

  function handleAutocompleteSelect(item: { name: string; value?: string; mention?: MentionChoice }) {
    if (autocompleteMode === 'command') {
      // Replace only the command name portion, preserving any text after it
      const afterSlash = inputText.slice(1);
      const spaceIndex = afterSlash.indexOf(' ');
      const rest = spaceIndex === -1 ? '' : afterSlash.slice(spaceIndex);
      inputText = '/' + item.name + (rest || ' ');
      if (policy.isRecap(item.name)) {
        void sendMessage();
        return;
      }
      const cursorPos = 1 + item.name.length + 1; // after "/{name} "
      selectedCommand = policy.nativeCommand(item.name) ?? null;
      if (selectedCommand?.hasArgCompletions) {
        autocompleteVisible = true;
        autocompleteMode = 'args';
      } else {
        autocompleteVisible = false;
      }
      tick().then(() => {
        if (textareaEl) {
          textareaEl.selectionStart = textareaEl.selectionEnd = cursorPos;
        }
      });
    } else if (autocompleteMode === 'fileRefs' || autocompleteMode === 'conversations' || autocompleteMode === 'mentions') {
      const isConversationReference = autocompleteMode === 'conversations';
      const cursor = textareaEl?.selectionStart ?? editor.text.length;
      const tokenStart = cursor - (isConversationReference ? conversationQuery.length + 1 : (fileRefPrefix?.length ?? 0));
      const displayed = isBangCommand ? inputText : editor.text;
      if (displayed.slice(tokenStart, cursor) !== (isConversationReference ? '#' + conversationQuery : fileRefPrefix)) {
        handleAutocompleteDismiss();
        return;
      }
      const value = item.value ?? item.name;
      const selection =
        isConversationReference || item.mention
          ? { insertedText: value + (/^[\s.,;:!?]/.test(editor.text.slice(cursor)) ? '' : ' '), isDirectory: false, nextPrefix: null }
          : resolveFileRefSelection(fileReferenceToken(value, members));
      const slice = isBangCommand ? inputText.slice.bind(inputText) : editor.slice;
      inputText = slice(0, tokenStart) + selection.insertedText + slice(cursor);
      const cursorPos = tokenStart + (isConversationReference ? projectReferences(selection.insertedText).text.length : selection.insertedText.length);
      if (selection.isDirectory) {
        // Directory — keep the menu open so the user can drill in
        autocompleteVisible = true;
        autocompleteMode = 'fileRefs';
        fileRefPrefix = selection.nextPrefix;
      } else {
        autocompleteVisible = false;
      }
      tick().then(() => {
        if (textareaEl) {
          textareaEl.selectionStart = textareaEl.selectionEnd = cursorPos;
          autoResize();
        }
      });
    } else {
      // Args mode — replace only up to cursor, preserving any text after it
      const commandName = selectedCommand?.name ?? '';
      const prefix = '/' + commandName + ' ';
      const cursor = textareaEl?.selectionStart ?? inputText.length;
      const rest = editor.slice(cursor);
      const argValue = item.value ?? item.name;
      inputText = prefix + argValue + rest;
      const cursorPos = prefix.length + argValue.length;
      autocompleteVisible = false;
      selectedCommand = null;
      tick().then(() => {
        if (textareaEl) {
          textareaEl.selectionStart = textareaEl.selectionEnd = cursorPos;
        }
      });
    }
    recordDraftEdit();
    setSurfaceDraft(draftMessage);
    autoResize();
  }

  function handleAutocompleteDismiss() {
    autocompleteVisible = false;
    selectedCommand = null;
  }

  async function insertTeamMention() {
    const field = textareaEl;
    if (!field) return;
    focusTextarea();
    const before = editor.slice(0, field.selectionStart);
    const after = editor.slice(field.selectionEnd);
    const prefix = mentionPrefix(before);
    const token = prefix ? '' : before && !/\s$/.test(before) ? ' @' : '@';
    const cursor = field.selectionStart + token.length;
    inputText = before + token + (after && !/^\s/.test(after) ? ' ' : '') + after;
    await tick();
    if (field !== textareaEl) return;
    field.setSelectionRange(cursor, cursor);
    handleInput();
  }

  function insertSlash() {
    if (!textareaEl) return;
    const start = textareaEl.selectionStart ?? inputText.length;
    const end = textareaEl.selectionEnd ?? start;
    const after = editor.slice(end);
    const needsSpace = start === 0 && after.length > 0 && after[0] !== ' ';
    inputText = editor.slice(0, start) + '/' + (needsSpace ? ' ' : '') + after;
    const cursorPos = start + 1;
    handleInput();
    autoResize();
    textareaEl.focus();
    // Place cursor after the inserted slash
    tick().then(() => {
      textareaEl!.selectionStart = textareaEl!.selectionEnd = cursorPos;
    });
  }

  function setOpenReply(source: string | undefined) {
    if (conversation) conversationRegistry.setDraftOpenReply(conversation.conversationId, source);
  }

  function updateChips(next: ReplyChip[]) {
    historyStash = null;
    chips = next;
    setSurfaceDraft(draftMessage);
  }

  function removeQuote(index: number) {
    removedQuote = { chip: chips[index], index };
    updateChips(chips.toSpliced(index, 1));
  }

  async function undoRemoveQuote() {
    if (!removedQuote) return;
    const { chip, index } = removedQuote;
    removedQuote = undefined;
    updateChips(chips.toSpliced(index, 0, chip));
    await tick();
    await replies?.preview(chip, !isMobileViewport());
  }

  export function addToReply(conversationId: string, chip: ReplyChip, focus = true): boolean {
    if (!textareaEl?.isConnected || conversationId !== conversation?.conversationId || conversationId !== lastViewedSurfaceKey) return false;
    if (isCommand) {
      blockedReply = { conversationId, command: inputText };
      return false;
    }
    handleAutocompleteDismiss();
    removedQuote = undefined;
    // Retrying from a suspended response window can deliver the same quote twice.
    const index = chips.findIndex((answer) => !answer.diff && answer.source === chip.source);
    updateChips(index < 0 ? [...chips, chip] : chips.with(index, chip));
    if (!chip.passage && focus && !isMobileViewport()) focusTextarea();
    return true;
  }

  function makePlainText(index: number) {
    const chip = chips[index];
    const body = policy.isCommand(chip.body) ? `Answer: ${chip.body}` : chip.body;
    inputText = [inputText, body].filter(Boolean).join('\n\n');
    updateChips(chips.filter((_, i) => i !== index));
    focusTextarea();
    settleComposerText(inputText);
  }

  async function addContext(token: string, mention = false) {
    if (!textareaEl) return;
    const command = token.startsWith('/');
    if (!command && !mention) token = fileReferenceToken(token, members);
    const prefix = mention ? mentionPrefix(editor.text.slice(0, textareaEl.selectionStart)) : undefined;
    const start = command ? 0 : textareaEl.selectionStart - (prefix?.length ?? 0);
    const end = command ? (inputText.match(/^\/\S*/)?.[0].length ?? 0) : textareaEl.selectionEnd;
    const before = editor.slice(0, start);
    const after = editor.slice(end);
    const insertion = (before && !/\s$/.test(before) ? ' ' : '') + token + (/^\s/.test(after) ? '' : ' ');
    inputText = before + insertion + after;
    selectedCommand = command ? (policy.nativeCommand(token.slice(1)) ?? null) : null;
    await tick();
    const cursor = start + insertion.length + (command && after.startsWith(' ') ? 1 : 0);
    textareaEl?.setSelectionRange(cursor, cursor);
    focusTextarea();
    handleInput();
    if (!command) handleAutocompleteDismiss();
  }

  function handleWindowKeydown(e: KeyboardEvent) {
    // Textareas handle Escape themselves so autocomplete keeps precedence and
    // the abort command is sent only once. A window listener covers keyboard
    // focus elsewhere in the conversation view, regardless of window width.
    if (e.key !== 'Escape' || e.defaultPrevented || branchTreeStore.state.open || loginStore.state.flow !== 'idle' || !canCancel) return;
    if (e.target instanceof Element && e.target.closest('[role="dialog"], [role="alertdialog"], [role="menu"], dialog[open]')) return;
    e.preventDefault();
    handleAbort();
  }

  async function dequeueSteeringMessage(text: string): Promise<void> {
    const conversationId = conversation?.conversationId;
    if (!conversationId) return;
    try {
      const response = await conversationRegistry.sendSurfaceCommand(conversationId, { type: 'dequeue_steering', message: text });
      if (!response.success) console.error('Failed to dequeue steering message:', response.error);
    } catch (error) {
      console.error('Failed to dequeue steering message:', error);
    }
  }

  function settleComposerText(text: string): void {
    const surfaceKey = activeSurfaceKey;
    // Caret to the end and height fit, once Svelte has written the value into
    // the textarea (scrollHeight reads stale otherwise).
    tick().then(() => {
      if (!textareaEl || surfaceKey !== activeSurfaceKey) return;
      textareaEl.selectionStart = textareaEl.selectionEnd = text.length;
      autoResize();
    });
  }

  function applyHistoryEntry(text: string): void {
    loadDraft(text);
    setSurfaceDraft(text);
    // A pending steering message pulled into the composer leaves the queue so
    // the agent never receives it; the pill shrinks via queue_update.
    const queued = conversation?.pendingSteeringMessages;
    if (recallsQueue && queued && queued.lastIndexOf(text) !== -1) void dequeueSteeringMessage(text);
    settleComposerText(inputText);
  }

  function recallPrevious(): boolean {
    const entries = historyEntries;
    if (entries.length === 0) return false;
    if (historyStash === null) historyStash = draftMessage;
    const index = entries.lastIndexOf(draftMessage);
    const next = index === -1 ? entries.length - 1 : Math.max(0, index - 1);
    applyHistoryEntry(entries[next]);
    return true;
  }

  function recallNext(): boolean {
    if (historyStash === null) return false;
    const entries = historyEntries;
    const index = entries.lastIndexOf(draftMessage);
    if (index !== -1 && index < entries.length - 1) {
      applyHistoryEntry(entries[index + 1]);
      return true;
    }
    // Past the newest entry: restore the stashed draft and leave history mode.
    restoreHistoryStash();
    return true;
  }

  // Exits history mode with the stashed draft (or an empty composer when the
  // draft itself was empty). Shared by Down past the newest entry and by End
  // at the end of the current entry.
  function restoreHistoryStash(): void {
    loadDraft(historyStash ?? '');
    setSurfaceDraft(draftMessage);
    historyStash = null;
    settleComposerText(inputText);
  }

  function handleKeydown(e: KeyboardEvent) {
    if (e.key === 'Escape' && loginStore.state.flow !== 'idle') return;
    if (e.key === 'Enter' && e.isComposing) return;
    if (e.key === 'ArrowUp' && e.altKey) return;
    if ((directed || policy.handlesDeliveryKeys) && e.key === 'Enter' && !e.shiftKey && (e.altKey || e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      if (!e.altKey && e.ctrlKey !== e.metaKey && deliveries[1]) void sendMessage(deliveries[1]);
      return;
    }

    // Intercept keys when autocomplete is visible
    if (showAutocomplete && autocompleteRef) {
      if (e.key === 'ArrowUp' && autocompleteRef.moveUp()) {
        e.preventDefault();
        return;
      }
      if (e.key === 'ArrowDown' && autocompleteRef.moveDown()) {
        e.preventDefault();
        return;
      }
      if (!e.shiftKey && (e.key === 'Tab' || e.key === 'Enter') && autocompleteRef.accept()) {
        e.preventDefault();
        return;
      }
      if (e.key === 'Escape' && autocompleteRef.dismiss()) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
    }

    if (e.key === 'Escape' && canCancel) {
      e.preventDefault();
      e.stopPropagation();
      handleAbort();
      return;
    }

    if (e.key === 'Escape' && draft && rootConversationId && !hasContent && !e.defaultPrevented && !e.isComposing && !e.repeat) {
      e.preventDefault();
      e.stopPropagation();
      rotation.close(rootConversationId);
      return;
    }

    // History recall only in message mode. Up steps to older entries when the
    // caret sits on the first visual row (soft-wrapped rows count); Down steps
    // forward from the last visual row, so multiline caret movement stays untouched.
    if (!isBangCommand && (e.key === 'ArrowUp' || e.key === 'ArrowDown') && textareaEl) {
      if (e.key === 'ArrowUp' && caretOnFirstVisualRow(textareaEl) && recallPrevious()) {
        e.preventDefault();
        return;
      }
      if (e.key === 'ArrowDown' && caretOnLastVisualRow(textareaEl) && recallNext()) {
        e.preventDefault();
        return;
      }
    }

    // End at the end of the current entry drops straight to the list bottom —
    // the stashed draft (or empty) — and leaves history mode. Caret elsewhere
    // keeps the native jump to line end. Mod+End sticks the transcript to the
    // bottom globally.
    if (e.key === 'End' && historyStash !== null && textareaEl && textareaEl.selectionStart === textareaEl.value.length) {
      restoreHistoryStash();
      e.preventDefault();
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void sendMessage();
    }
  }

  const placeholder = $derived(
    conversation?.archived
      ? conversation.archivedTask
        ? 'Restore task to send…'
        : 'Send to unarchive…'
      : policy.placeholder({ mobile: isMobileViewport(), draft, done: !activeChild && !!doneRevision(conversation) }),
  );
  // Keep the same layer painting text while a partial handle becomes a mention.
  const showMirror = $derived(mentionEnabled || (editor.hasReferences && !isBangCommand));
  const textareaClass =
    'text-foreground placeholder:text-muted-foreground block w-full resize-none overflow-hidden transition-[border-color,box-shadow] focus:outline-none disabled:cursor-not-allowed max-md:border-border max-md:bg-secondary max-md:focus:border-ring max-md:focus:ring-ring max-md:rounded-xl max-md:border max-md:py-3 max-md:pl-4 max-md:pr-11 max-md:text-sm max-md:focus:ring-1 md:min-h-[68px] md:px-1.5 md:py-0.5 md:text-[15px] md:leading-[1.55]';
</script>

<svelte:window onkeydown={handleWindowKeydown} />

<div
  data-rotation-protected={attachmentCount || dragOver ? true : undefined}
  class="bg-background max-md:border-border relative shrink-0 max-md:border-t max-md:px-3 max-md:pt-2 max-md:pb-[max(env(safe-area-inset-bottom),8px)]"
>
  {#if conversation?.isStreaming && !isMobileViewport()}
    <div class="text-muted-foreground flex min-h-[var(--conversation-working-height)] items-center gap-2.5 px-2.5 pb-2 text-xs">
      <span class="bg-primary ring-primary/10 size-1.5 rounded-full ring-4"></span>
      <span role="status">Working…</span>
      {#if canCancel}
        <button
          class="text-foreground hover:bg-accent ml-auto flex items-center gap-2 rounded-md px-2 py-1"
          onpointerdown={(e) => e.preventDefault()}
          onclick={handleAbort}
          title="Abort"
          aria-keyshortcuts="Escape"
        >
          <span class="size-2 rounded-[1px] bg-current"></span>
          Stop
        </button>
      {/if}
    </div>
  {/if}

  {#snippet attachedReplies()}
    {#if removedQuote && !/^[!/]/.test(inputText.trimStart())}
      <div role="status" class="text-muted-foreground mb-1 flex items-center gap-1 text-[13px]">
        Quote removed
        <button type="button" class="min-h-9 rounded px-2 font-medium text-(--link) hover:bg-(--link)/10" onclick={undoRemoveQuote}>Undo</button>
      </div>
    {/if}
    {#if chips.length}
      {#key activeSurfaceKey}
        <ReplyChips
          bind:this={replies}
          bind:openSource={() => conversation?.draftOpenReply, setOpenReply}
          {chips}
          {showPassage}
          staleQuotes={quotes.stale}
          onchange={updateChips}
          onPlainText={makePlainText}
          onRemoveQuote={removeQuote}
        />
      {/key}
    {/if}
  {/snippet}

  {#snippet address()}
    <button
      type="button"
      class="text-muted-foreground hover:text-foreground md:hover:bg-accent flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 text-xs max-md:mb-1 max-md:min-h-7 max-md:max-w-full md:h-9 md:max-w-[75%]"
      aria-label="Mention a Team member"
      aria-describedby={teamAddress ? 'team-recipients' : undefined}
      title={teamAddress || 'Mention a Team member'}
      onpointerdown={(e) => e.preventDefault()}
      onclick={insertTeamMention}
    >
      {#if teamAddress}
        To <span id="team-recipients" class="text-foreground truncate"><InlineMentions text={teamAddress} {members} /></span>
      {:else}
        <span class="font-semibold">@</span> Mention a member
      {/if}
    </button>
  {/snippet}

  {@render beforeComposer?.()}
  {#if team && mentionEnabled && isMobileViewport()}{@render address()}{/if}
  {#if isMobileViewport()}{@render attachedReplies()}{/if}
  <div data-queue-anchor class="composer-row relative flex items-end gap-2">
    {#if offersSlashSuggestions && !noConversation && !chips.length && !inputText.startsWith('/')}
      <button
        class="text-muted-foreground bg-secondary border-border hover:bg-accent active:bg-accent/70 flex shrink-0 items-center justify-center rounded-lg border px-3 py-3 transition-colors md:hidden"
        onpointerdown={(e) => e.preventDefault()}
        onclick={insertSlash}
        title="Slash commands"
      >
        <span class="text-sm leading-5 font-bold">/</span>
      </button>
    {/if}

    <!-- History recall position: entries above, draft or exit below -->
    {#if historyNavigation}
      <div
        class="text-muted-foreground flex w-4 shrink-0 flex-col items-center justify-center gap-1 self-stretch md:absolute md:inset-y-0 md:-left-4"
        aria-hidden="true"
        data-testid="composer-history-nav"
      >
        {#if historyNavigation.older}
          <ChevronUp class="size-4" />
        {/if}
        <ChevronDown class="size-4" />
      </div>
    {/if}

    <!-- Textarea with autocomplete and file drop zone -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      use:observeComposer
      class="composer-box relative min-w-0 flex-1 md:rounded-[19px] md:border md:px-3 md:pt-[13px] md:pb-2.5 md:shadow-md md:transition-colors
        {isBangCommand ? 'md:border-warning md:bg-warning/10' : 'md:border-input md:bg-secondary md:focus-within:border-ring/70'}
        {dragOver ? 'md:ring-ring md:ring-2' : ''}"
      ondragover={handleDragOver}
      ondragleave={handleDragLeave}
      ondrop={handleDrop}
    >
      <CommandAutocomplete
        bind:this={autocompleteRef}
        items={policy.commandItems}
        query={autocompleteQuery}
        visible={showAutocomplete}
        mode={autocompleteMode}
        mentions={suggestMentions ? suggestions : []}
        explicitHandle={suggestMentions && choices.some(({ member, scope }) => scope === 'explicit' && '@' + member.handle === autocompleteQuery.toLowerCase())}
        conversationId={conversation?.conversationId ?? ''}
        commandName={selectedCommand?.name ?? ''}
        onselect={handleAutocompleteSelect}
        ondismiss={handleAutocompleteDismiss}
      />

      {#if !isMobileViewport()}{@render attachedReplies()}{/if}
      {#if unsupportedImage}
        <p class="text-destructive mb-1 text-xs" role="alert">This conversation doesn’t support image input. Remove the image before sending.</p>
      {:else if commandWithFiles}
        <p class="text-destructive mb-1 text-xs" role="alert">Remove attached files before running a command.</p>
      {:else if commandWithAnswers}
        <p class="text-destructive mb-1 text-xs" role="alert">
          Remove attached {chips.some((chip) => chip.diff || chip.passage) ? 'replies' : 'answers'} before running a command.
        </p>
      {:else if quotes.state === 'wrongConversation'}
        <p class="mb-1 text-xs text-(--error-foreground)" role="alert">Remove quotes from other conversations before sending.</p>
      {:else if quotes.state === 'tooMany'}
        <p class="mb-1 text-xs text-(--error-foreground)" role="alert">Include at most {MAX_DIFF_QUOTES} diff quotes per message.</p>
      {:else if quotes.state === 'failed'}
        <p class="mb-1 text-xs text-(--error-foreground)" role="alert">
          Could not check quoted changes.
          <button type="button" class="p-1 text-(--link) underline" disabled={!canSend} onclick={() => void quotes.check()}>Retry</button>
        </p>
      {:else if missingComment}
        <p class="mb-1 text-xs text-(--error-foreground)" role="alert">Add a comment to each quote before sending.</p>
      {:else if quotes.state === 'checking'}
        <p class="text-muted-foreground mb-1 text-xs" role="status">Checking quoted changes…</p>
      {:else if blockedReply?.conversationId === activeSurfaceKey && blockedReply.command === inputText}
        <p class="text-destructive mb-1 text-xs" role="alert">Clear the command before adding to your reply.</p>
      {:else if chatFailure && chatFailure.conversationId === activeSurfaceKey}
        <p class="text-destructive mb-1 text-xs" role="alert">{chatFailure.message}</p>
      {/if}

      {#if attachmentCount}
        <div class="pan-x mb-1 flex items-center gap-2 overscroll-contain p-1.5 md:-mt-1.5">
          {#each recalledFiles as file, index (index)}
            <AttachmentChip
              {file}
              remove={() => {
                recalledFiles = recalledFiles.filter((_, i) => i !== index);
                setSurfaceDraft(draftMessage);
              }}
            />
          {/each}
          {#if files}
            <FileTray {files} input={textareaEl} retry={() => void sendMessage(files && deliveries.includes(files.retryDelivery) ? files.retryDelivery : undefined)} />
          {/if}
          {#each draftImages as src, i (i)}
            <div class="group relative shrink-0">
              <img {src} alt="Staged" class="border-border h-16 w-16 rounded-lg border object-cover md:rounded-xl md:border-current/15" />
              <button
                class="bg-background/80 text-foreground hover:bg-destructive hover:text-destructive-foreground border-border absolute -top-1.5 -right-1.5 flex h-5 w-5 items-center justify-center rounded-full border shadow-sm transition-colors"
                onclick={() => removeImage(i)}
                title="Remove image"
              >
                <X class="size-3" />
              </button>
            </div>
          {/each}
        </div>
      {/if}

      <div class:relative={!isBangCommand}>
        {#if showMirror}
          <div
            bind:this={mirror}
            aria-hidden="true"
            class="{textareaClass} pointer-events-none absolute inset-0 z-10 overflow-hidden! border-transparent! bg-transparent! wrap-break-word whitespace-pre-wrap"
          >
            <ConversationReferences projection={editor} mirror />{editor.text.endsWith('\n') ? '\u200b' : ''}
          </div>
        {/if}
        <textarea
          bind:this={messageTextareaEl}
          value={editor.text}
          id={isBangCommand ? undefined : 'conversation-composer'}
          onbeforeinput={deleteReference}
          oncopy={copyReferences}
          oncut={copyReferences}
          onscroll={syncMirror}
          oninput={(event) => editMessage(event.currentTarget, event)}
          onkeydown={handleKeydown}
          onclick={updateAutocomplete}
          onpaste={handlePaste}
          disabled={noConversation}
          tabindex={isBangCommand ? -1 : 0}
          aria-hidden={isBangCommand}
          rows={1}
          {placeholder}
          autocapitalize="sentences"
          spellcheck={!isMobileViewport()}
          aria-label="Message"
          aria-describedby={argumentHint ? 'conversation-composer-argument-hint' : undefined}
          class="{textareaClass}
          {showMirror ? 'caret-foreground text-transparent! selection:bg-(--link)/35 selection:text-transparent' : ''}
          {isBangCommand ? 'pointer-events-none absolute inset-0 opacity-0' : ''}
          {dragOver ? 'max-md:ring-ring max-md:ring-2' : ''}"></textarea>
      </div>
      <textarea
        bind:this={bashTextareaEl}
        bind:value={inputText}
        id={isBangCommand ? 'conversation-composer' : undefined}
        oninput={handleInput}
        onkeydown={handleKeydown}
        onclick={updateAutocomplete}
        onpaste={handlePaste}
        disabled={noConversation}
        tabindex={isBangCommand ? 0 : -1}
        aria-hidden={!isBangCommand}
        rows={1}
        autocapitalize="none"
        spellcheck={false}
        aria-label="Bash command"
        class="{textareaClass}
          {isBangCommand
          ? 'max-md:border-warning max-md:bg-warning/10 max-md:focus:border-warning max-md:focus:ring-warning font-mono [font-variant-ligatures:none]'
          : 'pointer-events-none absolute inset-0 opacity-0'}
          {dragOver ? 'max-md:ring-ring max-md:ring-2' : ''}"></textarea>

      <div class="md:text-muted-foreground md:flex md:flex-wrap md:items-center md:gap-1 md:text-xs">
        {#if !isMobileViewport() && team && mentionEnabled}
          {@render address()}
        {:else if !isMobileViewport() && !team}
          {#key activeSurfaceKey}
            <ComposerTools
              allowContext={!durable}
              disabled={noConversation}
              conversationId={activeSurfaceKey}
              {policy}
              mentions={mentionEnabled ? suggestions : []}
              onopen={handleAutocompleteDismiss}
              onfiles={(picked) => files?.add(picked)}
              oninsert={addContext}
            />
          {/key}
        {/if}
        <div class="md:ml-auto md:flex md:items-center md:gap-1">
          {#if !isMobileViewport()}
            {#if policy.showUsage}<ComposerUsage />{/if}
            {#if policy.supportsVoice && serverCapabilities.voice}
              <CallButton conversationId={conversation?.conversationId} />
            {/if}
          {/if}
          {#key `${activeSurfaceKey}:${deliveries.join(':')}:${isMobileViewport()}`}
            <ChatDeliveryButton
              archived={conversation?.archived}
              {deliveries}
              draft={chips.length ? replyPreview(draftMessage) : inputText}
              {attachmentCount}
              streaming={policy.streamingDelivery && !directed && !team}
              disabled={!canSubmit}
              onsubmit={(intent) => void sendMessage(intent)}
            />
          {/key}
        </div>
      </div>
    </div>
  </div>
  {#if argumentHint}
    <p id="conversation-composer-argument-hint" class="text-muted-foreground mx-auto mt-1 max-w-3xl px-4 text-xs break-words">{argumentHint}</p>
  {/if}
</div>

{#if restore}
  {@const request = restore}
  <RestoreForSend task={request.task} ready={request.resolve} cancel={() => request.resolve()} />
{/if}

{#if handoffState}
  <HandoffDialog
    open={true}
    initialPrompt={handoffState.initialPrompt}
    initialHarnessId={handoffState.initialHarnessId}
    initialProvider={handoffState.initialProvider}
    initialModelId={handoffState.initialModelId}
    currentWorkspacePath={handoffState.currentWorkspacePath}
    workspaces={handoffWorkspaces}
    onCancel={cancelHandoff}
    onConfirm={confirmHandoff}
  />
{/if}

<style>
  @media (min-width: 48rem) {
    :global(.inline-select-panel) + .composer-row .composer-box {
      border-top-left-radius: 0;
      border-top-right-radius: 0;
      border-color: color-mix(in srgb, var(--border) 62%, transparent);
      box-shadow: none;
    }
  }
</style>
