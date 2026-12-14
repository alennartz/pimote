<script lang="ts">
  import type { QuestionControl, QuestionVote } from '@pimote/shared';
  import { flushSync, tick, untrack } from 'svelte';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import MessageSquarePlus from '@lucide/svelte/icons/message-square-plus';
  import Pause from '@lucide/svelte/icons/pause';
  import Play from '@lucide/svelte/icons/play';
  import SkipForward from '@lucide/svelte/icons/skip-forward';
  import { observeCountdown } from '#lib/countdown.svelte.js';
  import { getExtensionUiQueue, INLINE_METHODS, type AnswerEdit, type AnswerDraft as AnswerEditor } from '#lib/stores/extension-ui-queue.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import CountdownHoldBadge from './CountdownHoldBadge.svelte';
  import CountdownTrack from './CountdownTrack.svelte';

  interface ParsedOption {
    value: string;
    label: string;
    description?: string;
  }

  function parseOption(raw: string): ParsedOption {
    let text = raw.replace(/^\d\.\s+/, '');
    const dashMatch = text.match(/^(.+?)\s+[—–]\s+(.+)$/s);
    if (dashMatch) {
      return { value: raw, label: dashMatch[1]!.trim(), description: dashMatch[2]!.trim() };
    }
    return { value: raw, label: text.trim() };
  }

  // A question appears without user action, so a tap already traveling toward
  // the panel must not answer it.
  const TAP_GUARD_MS = 400;

  const uiQueue = getExtensionUiQueue();
  const editorInputId = $props.id();
  let editorOpener: HTMLElement | undefined;
  let editorInput: HTMLTextAreaElement | undefined = $state();
  let mobile = $derived(isMobileViewport());
  let highlightIndex = $state(-1);
  let collapsed = $state(false);
  let panelEl: HTMLDivElement | undefined = $state();
  let questionAction = $state<{ pending: boolean; error?: string }>({ pending: false });
  let tapGuardUntil = 0;
  let guardedRequestKey: string | null = null;

  // Filter to only show dialogs for the viewed conversation surface — a root
  // session's pending question stays hidden while a subagent view is open.
  let current = $derived.by(() => {
    const surfaceId = sessionRegistry.viewedSurfaceSessionId;
    return uiQueue.all.find((r) => INLINE_METHODS.has(r.method) && r.sessionId === surfaceId) ?? null;
  });

  const currentKey = $derived(current ? `${current.sessionId}\u0000${current.requestId}` : null);
  const editor = $derived(current ? uiQueue.getAnswerDraft(current) : null);
  const questionVote = $derived(current?.question?.ownVote);
  const countdown = observeCountdown(() => current?.question?.countdown);

  // Reset highlight + expand, and re-arm the tap guard, when a new request appears
  $effect(() => {
    const key = currentKey;
    if (!key || key === guardedRequestKey) return;
    guardedRequestKey = key;
    highlightIndex = -1;
    collapsed = false;
    questionAction = { pending: false };
    tapGuardUntil = Date.now() + TAP_GUARD_MS;
  });

  // Focus the first answer unless the user is composing a non-empty draft.
  $effect(() => {
    const key = currentKey;
    const panel = panelEl;
    if (!key || !panel) return;
    const active = document.activeElement;
    const activeHasText =
      ((active instanceof HTMLTextAreaElement || active instanceof HTMLInputElement) && active.value.trim().length > 0) ||
      (active instanceof HTMLElement && active.isContentEditable && (active.textContent?.trim().length ?? 0) > 0);
    if (activeHasText) return;

    void tick().then(() => {
      if (panelEl !== panel || currentKey !== key) return;
      if (document.activeElement !== active && document.activeElement !== document.body) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open]')) return;
      if (mobile && editorInput) {
        panel.focus();
        return;
      }
      (editorInput ?? panel.querySelector<HTMLButtonElement>('[data-inline-answer]') ?? panel).focus();
    });
  });

  let displayedRequest: { sessionId: string; requestId: string } | null = null;
  let answeredRequest: { sessionId: string; requestId: string } | null = null;

  $effect.pre(() => {
    const next = current;
    const previous = displayedRequest;
    if (previous && (next?.sessionId !== previous.sessionId || next?.requestId !== previous.requestId)) {
      editorOpener = undefined;
      const answeredHere = answeredRequest?.sessionId === previous.sessionId && answeredRequest.requestId === previous.requestId;
      if (answeredHere) answeredRequest = null;
      if (!next && sessionRegistry.viewedSessionId === previous.sessionId && !untrack(isMobileViewport) && (answeredHere || panelEl?.contains(document.activeElement))) {
        void restoreComposerFocus(previous.sessionId, document.activeElement);
      }
    }
    displayedRequest = next ? { sessionId: next.sessionId, requestId: next.requestId } : null;
  });

  async function restoreComposerFocus(sessionId: string, previousFocus: Element | null): Promise<void> {
    await tick();
    if (sessionRegistry.viewedSessionId !== sessionId || uiQueue.all.some((request) => request.sessionId === sessionId) || untrack(isMobileViewport)) return;
    if (document.activeElement !== previousFocus && document.activeElement !== document.body) return;
    if (document.querySelector('[role="dialog"][aria-modal="true"], [role="alertdialog"][aria-modal="true"], dialog[open]')) return;
    const composer = document.getElementById('session-composer');
    if (composer instanceof HTMLTextAreaElement && !composer.disabled) composer.focus();
  }

  function toggleCollapsed(event: MouseEvent) {
    event.stopPropagation();
    collapsed = !collapsed;
  }

  function sendResponse(data: { value?: string; confirmed?: boolean; cancelled?: boolean }) {
    if (!current) return;
    answeredRequest = { sessionId: current.sessionId, requestId: current.requestId };
    uiQueue.sendResponse(current.requestId, current.sessionId, data);
  }

  // A pointer activation inside the window is a stray tap. Key and assistive
  // activations report detail 0 and stay deliberate.
  function guarded(event: MouseEvent): boolean {
    return event.detail > 0 && Date.now() < tapGuardUntil;
  }

  function handleSelect(event: MouseEvent, optionIndex: number, value: string) {
    if (guarded(event)) return;
    respondSelect(optionIndex, value);
  }

  function handleConfirm(event: MouseEvent, confirmed: boolean) {
    if (guarded(event)) return;
    respondConfirm(confirmed);
  }

  async function sendQuestionAction(action: { vote: QuestionVote } | { questionControl: QuestionControl }, draft?: AnswerEditor) {
    const key = currentKey;
    const request = current;
    const state = questionAction;
    if (!request?.question || state.pending) return;
    state.pending = true;
    state.error = undefined;
    const accepted = await uiQueue.sendResponse(request.requestId, request.sessionId, action);
    state.pending = false;
    if (currentKey !== key || questionAction !== state) {
      if (accepted && draft && uiQueue.getAnswerDraft(request) === draft) uiQueue.setAnswerDraft(request, null);
      return;
    }
    if (!accepted) {
      state.error = 'vote' in action ? 'Could not send your vote. Try again.' : 'Could not update the countdown. Try again.';
    } else if (draft && editor === draft) {
      closeAnswerEditor(draft);
    }
  }

  function respondSelect(optionIndex: number, value: string, draft?: AnswerEditor) {
    if (current?.question) {
      const previousNote = questionVote && 'optionIndex' in questionVote && questionVote.optionIndex === optionIndex ? questionVote.annotation : undefined;
      const annotation = draft ? draft.text : previousNote;
      void sendQuestionAction({ vote: { optionIndex, ...(annotation?.trim() && { annotation }) } }, draft);
      return;
    }
    sendResponse({ value: draft?.text.trim() ? `${value}\nAnnotation: ${draft.text}` : value });
  }

  function respondConfirm(confirmed: boolean) {
    sendResponse({ confirmed });
  }

  function handleCancel() {
    sendResponse({ cancelled: true });
  }

  function handleEditClick(event: MouseEvent & { currentTarget: HTMLElement }, edit: AnswerEdit) {
    if (guarded(event)) return;
    openAnswerEditor(edit, event.currentTarget);
  }

  function openAnswerEditor(edit: AnswerEdit, opener: HTMLElement) {
    if (!editor || editor.kind !== edit.kind || (editor.kind === 'note' && edit.kind === 'note' && editor.optionIndex !== edit.optionIndex)) {
      let text = '';
      if (questionVote) {
        if (edit.kind === 'other' && 'customAnswer' in questionVote) text = questionVote.customAnswer;
        if (edit.kind === 'note' && 'optionIndex' in questionVote && questionVote.optionIndex === edit.optionIndex) text = questionVote.annotation ?? '';
      }
      flushSync(() => {
        editorOpener = opener;
        if (current) uiQueue.setAnswerDraft(current, { ...edit, text });
      });
    }
    if (!mobile) editorInput?.focus();
  }

  function closeAnswerEditor(draft: AnswerEditor) {
    flushSync(() => {
      if (current && editor === draft) uiQueue.setAnswerDraft(current, null);
    });
    if (!collapsed && editorOpener?.isConnected) {
      editorOpener.focus();
    } else {
      panelEl?.querySelector<HTMLButtonElement>(collapsed ? '.panel-collapse' : '[data-inline-answer]')?.focus();
    }
  }

  function submitAnswerEdit(draft: AnswerEditor) {
    if (draft.kind === 'other') {
      if (!draft.text.trim()) return;
      if (current?.question) void sendQuestionAction({ vote: { customAnswer: draft.text } }, draft);
      else sendResponse({ value: draft.text });
      return;
    }
    respondSelect(draft.optionIndex, draft.value, draft);
  }

  function handleKeydown(event: KeyboardEvent, normalizedOptions: { value: string; parsed: ParsedOption }[]) {
    if (editor && event.key === 'Escape') event.stopPropagation();
    if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.altKey || event.metaKey) return;

    if (editor) {
      if (event.key === 'Escape') {
        event.preventDefault();
        closeAnswerEditor(editor);
        return;
      }
      if (mobile || (event.target instanceof Node && editorInput?.form?.contains(event.target))) {
        if (!mobile && event.target === editorInput && event.key === 'Enter' && !event.shiftKey) {
          event.preventDefault();
          submitAnswerEdit(editor);
        }
        return;
      }
    }

    if (current?.method === 'select' && (!current.question || !collapsed)) {
      if (event.key >= '1' && event.key <= '9') {
        const idx = parseInt(event.key) - 1;
        if (idx < normalizedOptions.length) {
          event.preventDefault();
          respondSelect(idx, normalizedOptions[idx]!.value);
          return;
        }
      }

      const optionButtons = panelEl ? [...panelEl.querySelectorAll<HTMLButtonElement>('[data-inline-answer]')] : [];
      const actionCount = Math.max(normalizedOptions.length, optionButtons.length);
      const focusedIndex = optionButtons.findIndex((button) => button === event.target);
      const focusedButton = optionButtons[focusedIndex];
      if (event.key === 'Tab' && !event.shiftKey && !mobile && current.allowCustomAnswer && focusedButton) {
        event.preventDefault();
        const option = normalizedOptions[focusedIndex];
        openAnswerEditor(option ? { kind: 'note', label: option.parsed.label, value: option.value, optionIndex: focusedIndex } : { kind: 'other' }, focusedButton);
        return;
      }

      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && actionCount > 0) {
        event.preventDefault();
        const index = focusedIndex >= 0 ? focusedIndex : highlightIndex;
        highlightIndex = event.key === 'ArrowDown' ? Math.min(index + 1, actionCount - 1) : Math.max(index - 1, 0);
        optionButtons[highlightIndex]?.focus();
        return;
      }

      if (event.key === 'Enter' && event.target === panelEl && highlightIndex >= 0 && highlightIndex < actionCount) {
        event.preventDefault();
        const option = normalizedOptions[highlightIndex];
        if (option) respondSelect(highlightIndex, option.value);
        else optionButtons[highlightIndex]?.click();
        return;
      }
    }

    if (current?.method === 'confirm') {
      if (event.key === 'y' || event.key === 'Y') {
        event.preventDefault();
        respondConfirm(true);
        return;
      }
      if (event.key === 'n' || event.key === 'N') {
        event.preventDefault();
        respondConfirm(false);
        return;
      }
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      handleCancel();
    }
  }
</script>

{#snippet collapseButton()}
  <button class="panel-collapse" aria-label={collapsed ? 'Expand' : 'Collapse'} aria-expanded={!collapsed} onclick={toggleCollapsed}>
    {#if mobile}
      <span class="text-xl leading-none">{collapsed ? '▾' : '▴'}</span>
    {:else}
      <ChevronDown size={17} class={collapsed ? 'rotate-180' : ''} aria-hidden="true" />
    {/if}
  </button>
{/snippet}

{#snippet answerEditor(draft: AnswerEditor)}
  <form
    class="answer-editor"
    class:inline-editor={!mobile}
    onsubmit={(event) => {
      event.preventDefault();
      submitAnswerEdit(draft);
    }}
  >
    <label for={editorInputId}>{draft.kind === 'other' ? 'Your answer' : `Note for ${draft.label} (optional)`}</label>
    <textarea id={editorInputId} class:annotation={draft.kind === 'note'} rows={mobile ? 3 : 2} bind:this={editorInput} bind:value={draft.text}></textarea>
    <div class="editor-actions">
      {#if !mobile}
        <div class="panel-hint editor-hint">
          <span><kbd>Enter</kbd> send</span>
          <span class="hint-sep">·</span>
          <span><kbd>Shift</kbd>+<kbd>Enter</kbd> new line</span>
        </div>
      {/if}
      <Button variant="outline" class="max-md:min-h-11 md:h-7" onclick={() => closeAnswerEditor(draft)}>Back</Button>
      <Button type="submit" class="max-md:min-h-11 md:h-7" disabled={questionAction.pending || (draft.kind === 'other' && !draft.text.trim())}>
        {current?.question?.countdown ? (questionVote ? 'Update vote' : 'Submit vote') : 'Submit answer'}
      </Button>
    </div>
  </form>
{/snippet}

{#if current}
  {#if current.method === 'select'}
    {@const rawOptions = current.options ?? []}
    {@const canEdit = current.allowCustomAnswer === true}
    {@const desktopNotes = canEdit && !mobile}
    {@const normalizedOptions = rawOptions.map((o) => {
      const str = typeof o === 'string' ? o : (o.label ?? o.value ?? String(o));
      const value = typeof o === 'string' ? o : (o.value ?? o.label ?? String(o));
      return { value, parsed: parseOption(str) };
    })}
    <div
      class="inline-select-panel"
      class:desktop-editable={desktopNotes}
      class:collapsed
      tabindex="0"
      role="dialog"
      data-rotation-prompt={editor ? undefined : true}
      aria-label={current.title ?? 'Select'}
      bind:this={panelEl}
      onkeydown={(e) => handleKeydown(e, normalizedOptions)}
    >
      <div class="panel-header">
        <span class="panel-title">
          {current.title ?? 'Select'}
          {#if current.question?.countdown}
            <span class="panel-title-meta" aria-live="polite">· {current.question.voteCount} {current.question.voteCount === 1 ? 'vote' : 'votes'}</span>
            {#if collapsed && current.question.countdown.held}
              <CountdownHoldBadge />
            {/if}
          {:else if collapsed}
            <span class="panel-title-meta">· {normalizedOptions.length} option{normalizedOptions.length === 1 ? '' : 's'}</span>
          {/if}
        </span>
        <div class="panel-header-actions">
          {@render collapseButton()}
          <button class="panel-cancel" class:editor-cancel={editor} onclick={handleCancel}>{current.question ? 'Cancel' : editor ? 'Cancel question' : 'Esc to cancel'}</button>
        </div>
      </div>
      {#if !collapsed}
        {#if current.message}
          <div class="panel-description">{current.message}</div>
        {/if}
        {#if current.question}
          {@const kickoff = current.question.countdown}
          {#if kickoff}
            {@const holdAction = kickoff.held ? 'Resume' : 'Hold'}
            <div role="group" aria-label="Voting countdown" class="mb-2">
              <div class="flex flex-wrap items-center justify-between gap-2">
                <div class="flex flex-wrap items-center gap-2">
                  {#if kickoff.held}<CountdownHoldBadge />{/if}
                  <span class="text-muted-foreground text-sm tabular-nums">{countdown.seconds}s remaining</span>
                </div>
                <div class="ml-auto flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    class="border-border max-md:size-11 max-md:rounded-full max-md:p-0"
                    aria-label={holdAction}
                    title={holdAction}
                    aria-disabled={questionAction.pending}
                    onclick={() => void sendQuestionAction({ questionControl: kickoff.held ? 'resume' : 'hold' })}
                  >
                    {#if kickoff.held}<Play class="size-4" aria-hidden="true" />{:else}<Pause class="size-4" aria-hidden="true" />{/if}
                    <span class="hidden md:inline">{holdAction}</span>
                  </Button>
                  <Button
                    size="sm"
                    class="hover:bg-primary/80 max-md:size-11 max-md:rounded-full max-md:p-0"
                    aria-label="Finish now"
                    title="Finish now"
                    aria-disabled={questionAction.pending}
                    onclick={() => void sendQuestionAction({ questionControl: 'finish' })}
                  >
                    <SkipForward class="size-5 md:size-4" aria-hidden="true" />
                    <span class="hidden md:inline">Finish now</span>
                  </Button>
                </div>
              </div>
              <CountdownTrack class="mt-2" fraction={countdown.fraction} held={kickoff.held} />
            </div>
          {/if}
          {#if questionAction.error || kickoff?.error}
            <p class="text-destructive mb-2 text-xs" role="alert">{questionAction.error ?? kickoff?.error}</p>
          {/if}
          {#if questionVote}
            <p class="text-muted-foreground mb-2 text-xs" role="status">Vote sent. You can change it.</p>
          {/if}
        {/if}
        <div hidden={mobile && editor !== null}>
          <div class="panel-options">
            {#each normalizedOptions as option, i (i)}
              {@const p = option.parsed}
              {@const draft = editor?.kind === 'note' && editor.optionIndex === i ? editor : null}
              {@const voted = questionVote && 'optionIndex' in questionVote && questionVote.optionIndex === i}
              <div class="option-row" class:desktop-note-row={desktopNotes} class:voted>
                <button
                  class="select-option"
                  data-inline-answer
                  class:highlighted={i === highlightIndex}
                  class:voted={voted && !desktopNotes}
                  aria-pressed={current.question?.countdown ? !!voted : undefined}
                  aria-disabled={current.question ? questionAction.pending : undefined}
                  onclick={(event) => handleSelect(event, i, option.value)}
                  onmouseenter={() => (highlightIndex = i)}
                  onfocus={() => (highlightIndex = i)}
                >
                  <span class="option-number">{i + 1}</span>
                  <span class="option-body">
                    <span class="option-heading">
                      <span class="option-label">{p.label}</span>
                      {#if voted}<span class="vote-label" aria-hidden="true">Your vote</span>{/if}
                    </span>
                    {#if p.description}
                      <span class="option-desc">{p.description}</span>
                    {/if}
                  </span>
                </button>
                {#if canEdit}
                  <Button
                    variant="ghost"
                    size="sm"
                    class={mobile ? 'text-muted-foreground size-11 self-start px-0' : 'annotate-action text-muted-foreground mr-1 h-9 min-w-[6.25rem] transition-colors'}
                    aria-label={mobile ? `Add note to ${p.label}` : `Annotate ${p.label}`}
                    aria-expanded={draft !== null}
                    onclick={(event) => handleEditClick(event, { kind: 'note', label: p.label, value: option.value, optionIndex: i })}
                    onfocus={() => (highlightIndex = i)}
                  >
                    {#if mobile}
                      <MessageSquarePlus class="size-4" aria-hidden="true" />
                    {:else}
                      <span class="annotate-label">Annotate</span>
                      <span class="annotate-shortcut">Tab to annotate</span>
                    {/if}
                  </Button>
                {/if}
              </div>
              {#if !mobile && draft}
                {@render answerEditor(draft)}
              {/if}
            {/each}
            {#if canEdit}
              {@const draft = editor?.kind === 'other' ? editor : null}
              {@const voted = questionVote && 'customAnswer' in questionVote}
              <button
                class="select-option other-option"
                data-inline-answer
                class:highlighted={normalizedOptions.length === highlightIndex}
                class:voted
                aria-expanded={draft !== null}
                onclick={(event) => handleEditClick(event, { kind: 'other' })}
                onmouseenter={() => (highlightIndex = normalizedOptions.length)}
                onfocus={() => (highlightIndex = normalizedOptions.length)}
              >
                <span class="option-number" aria-hidden="true">+</span>
                <span class="option-heading">
                  <span class="option-label">Other…</span>
                  {#if voted}<span class="vote-label">Your vote</span>{/if}
                </span>
                {#if !mobile}<span class="other-shortcut" aria-hidden="true">Tab to type</span>{/if}
              </button>
              {#if !mobile && draft}
                {@render answerEditor(draft)}
              {/if}
            {/if}
          </div>
          <div class="panel-hint">
            {#if !canEdit || normalizedOptions.length > 0}
              <span><kbd>1</kbd>–<kbd>{canEdit ? Math.min(normalizedOptions.length, 9) : normalizedOptions.length}</kbd> select</span>
              <span class="hint-sep">·</span>
            {/if}
            <span><kbd>↑↓</kbd> navigate</span>
            <span class="hint-sep">·</span>
            <span><kbd>Enter</kbd> {canEdit ? 'activate' : 'confirm'}</span>
            {#if canEdit && !mobile}
              <span class="hint-sep">·</span>
              <span><kbd>Tab</kbd> edit answer</span>
            {/if}
            <span class="hint-sep">·</span>
            <span><kbd>Esc</kbd> {editor ? 'close editor' : 'cancel'}</span>
          </div>
        </div>
        {#if mobile && editor}
          {@render answerEditor(editor)}
        {/if}
      {/if}
    </div>
  {:else if current.method === 'confirm'}
    <div
      class="inline-select-panel"
      class:collapsed
      tabindex="0"
      role="dialog"
      data-rotation-prompt
      aria-label={current.title ?? 'Confirm'}
      bind:this={panelEl}
      onkeydown={(e) => handleKeydown(e, [])}
    >
      <div class="panel-header">
        <span class="panel-title">{current.title ?? 'Confirm'}</span>
        <div class="panel-header-actions">
          {@render collapseButton()}
          <button class="panel-cancel" onclick={handleCancel}>Esc to cancel</button>
        </div>
      </div>
      {#if !collapsed}
        {#if current.message}
          <div class="panel-description">{current.message}</div>
        {/if}
        <div class="confirm-actions">
          <Button variant="outline" data-inline-answer onclick={(event) => handleConfirm(event, false)}>No</Button>
          <Button data-inline-answer onclick={(event) => handleConfirm(event, true)}>Yes</Button>
        </div>
        <div class="panel-hint">
          <span><kbd>Y</kbd> yes</span>
          <span class="hint-sep">·</span>
          <span><kbd>N</kbd> no</span>
          <span class="hint-sep">·</span>
          <span><kbd>Esc</kbd> cancel</span>
        </div>
      {/if}
    </div>
  {/if}
{/if}

<style>
  .inline-select-panel {
    border-top: 1px solid var(--border);
    background: var(--background);
    padding: 12px 16px;
    outline: none;
  }

  .desktop-editable {
    max-height: 65dvh;
    overflow-y: auto;
    scroll-padding-block: 12px;
  }

  .inline-select-panel:focus-visible {
    outline: 2px solid var(--ring);
    outline-offset: -2px;
  }

  .panel-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    margin-bottom: 8px;
  }

  .panel-title {
    font-size: 0.875rem;
    font-weight: 600;
    color: var(--foreground);
  }

  .panel-cancel {
    font-size: 0.7rem;
    color: var(--muted-foreground);
    background: none;
    border: none;
    cursor: pointer;
    opacity: 0.7;
    padding: 2px 6px;
    border-radius: 4px;
  }

  .panel-cancel.editor-cancel {
    min-height: 44px;
  }

  .panel-cancel:hover {
    opacity: 1;
    background: var(--accent);
  }

  .panel-header-actions {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .panel-collapse {
    color: var(--muted-foreground);
    background: none;
    border: 1px solid var(--border);
    cursor: pointer;
    opacity: 0.9;
    min-width: 36px;
    min-height: 36px;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 4px 10px;
    border-radius: 6px;
  }

  .panel-collapse:hover {
    opacity: 1;
    background: var(--accent);
  }

  .panel-title-meta {
    font-weight: 400;
    font-size: 0.75rem;
    color: var(--muted-foreground);
    margin-left: 4px;
  }

  .inline-select-panel.collapsed .panel-header {
    margin-bottom: 0;
  }

  .panel-description {
    font-size: 0.8rem;
    color: var(--muted-foreground);
    margin-bottom: 8px;
    line-height: 1.4;
  }

  .panel-options {
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .option-row {
    display: flex;
    align-items: center;
    gap: 4px;
  }

  .select-option {
    display: flex;
    min-width: 0;
    align-items: flex-start;
    gap: 10px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: none;
    text-align: left;
    font-size: 0.875rem;
    cursor: pointer;
    transition:
      background-color 0.1s,
      border-color 0.1s;
    color: var(--foreground);
  }

  .other-option {
    min-height: 44px;
    align-items: center;
  }

  .select-option:hover,
  .select-option.highlighted {
    background: var(--accent);
    border-color: var(--border);
  }

  .desktop-note-row {
    border: 1px solid transparent;
    border-radius: 10px;
  }

  .desktop-note-row.voted,
  .select-option.voted {
    background: color-mix(in srgb, var(--primary) 9%, var(--background));
    border-color: color-mix(in srgb, var(--primary) 22%, var(--border));
  }

  @media (hover: hover) {
    .desktop-note-row:not(:focus-within, :hover) :global(.annotate-action) {
      opacity: 0;
      pointer-events: none;
    }
  }

  .annotate-shortcut {
    display: none;
  }

  .desktop-note-row:has(.select-option:focus) .annotate-shortcut {
    display: inline;
  }

  .desktop-note-row:has(.select-option:focus) .annotate-label {
    display: none;
  }

  .other-shortcut {
    visibility: hidden;
    margin-inline-start: auto;
    color: var(--muted-foreground);
    font-size: 0.8rem;
  }

  .other-option:focus .other-shortcut {
    visibility: visible;
  }

  .option-number {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    background: var(--secondary);
    color: var(--muted-foreground);
    font-size: 0.75rem;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    line-height: 1;
  }

  .select-option:hover .option-number,
  .select-option.highlighted .option-number {
    background: var(--chart-3);
    color: var(--primary-foreground);
  }

  .option-body {
    display: flex;
    flex-direction: column;
    gap: 1px;
    min-width: 0;
    padding-top: 1px;
  }

  .option-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 2px 6px;
  }

  .option-label {
    font-weight: 500;
    line-height: 1.35;
  }

  .vote-label {
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--primary) 12%, transparent);
    color: var(--foreground);
    font-size: 0.75rem;
    line-height: 1.35;
    white-space: nowrap;
  }

  .option-desc {
    font-size: 0.8rem;
    color: var(--muted-foreground);
    line-height: 1.4;
  }

  .answer-editor {
    display: grid;
    gap: 8px;
  }

  .inline-editor {
    margin: 4px 0 8px 32px;
  }

  .answer-editor label {
    color: var(--foreground);
    font-size: 0.875rem;
    font-weight: 500;
  }

  .answer-editor textarea {
    width: 100%;
    padding: 8px 10px;
    border: 1px solid var(--border);
    border-radius: 8px;
    background: var(--background);
    color: var(--foreground);
    font-size: 1rem;
    resize: vertical;
  }

  .answer-editor textarea.annotation {
    font-size: 0.9375rem;
  }

  .answer-editor textarea:focus-visible {
    outline: 2px solid var(--ring);
  }

  .editor-actions,
  .confirm-actions {
    display: flex;
    gap: 8px;
    justify-content: flex-end;
    padding: 4px 0;
  }

  .editor-actions {
    flex-wrap: wrap;
    align-items: center;
  }

  .panel-hint {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding-top: 8px;
    font-size: 0.7rem;
    color: var(--muted-foreground);
    opacity: 0.7;
  }

  .editor-hint {
    margin-right: auto;
    padding-top: 0;
  }

  .panel-hint kbd {
    padding: 1px 4px;
    border-radius: 3px;
    background: var(--secondary);
    font-family: inherit;
    font-size: 0.65rem;
  }

  .hint-sep {
    opacity: 0.5;
  }

  @media (min-width: 48rem) {
    .inline-select-panel {
      --quiet: color-mix(in srgb, var(--foreground) 68%, transparent);
      width: 100%;
      padding: 13px 12px 11px;
      border: 1px solid color-mix(in srgb, var(--border) 62%, transparent);
      border-bottom: 0;
      border-radius: 19px 19px 0 0;
      background: var(--surface-sunken);
      overflow-wrap: anywhere;
    }

    .panel-header {
      padding: 0 6px 0 5px;
    }

    .panel-title {
      font-size: 16px;
      line-height: 1.45;
    }

    .panel-header-actions {
      flex: none;
      flex-direction: row-reverse;
      gap: 10px;
    }

    .panel-collapse {
      min-width: 28px;
      min-height: 28px;
      padding: 0;
      border: 0;
      border-radius: 7px;
    }

    .panel-cancel,
    .option-desc,
    .annotate-shortcut,
    .other-shortcut {
      color: var(--quiet);
    }

    .panel-cancel,
    .panel-hint {
      opacity: 1;
    }

    .panel-hint {
      color: color-mix(in srgb, var(--foreground) 75%, transparent);
      padding-left: 6px;
      font-size: 11px;
    }

    .panel-hint kbd {
      padding: 0 2px;
      background: none;
    }

    .select-option {
      padding-block: 7px;
      border-radius: 10px;
    }

    .option-desc {
      font-size: 12px;
    }

    .select-option:focus-visible {
      outline: none;
    }

    .desktop-note-row:is(:hover, :focus-within, :has(.highlighted)),
    .select-option:is(:hover, .highlighted, :focus-visible),
    .panel-collapse:hover {
      background: var(--muted);
      border-color: transparent;
    }

    .desktop-note-row .select-option {
      background: none;
    }

    .option-number {
      background: color-mix(in srgb, var(--foreground) 9%, transparent);
    }

    .select-option:is(:hover, .highlighted, :focus-visible) .option-number {
      background: var(--primary);
      color: var(--primary-foreground);
    }
  }
</style>
