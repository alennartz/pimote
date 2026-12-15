<script lang="ts">
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Badge } from '#lib/components/ui/badge/index.js';
  import type { Snippet } from 'svelte';
  import type { EditorView } from '@codemirror/view';
  import type { EditorLanguage } from '#lib/editor-language.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import X from '@lucide/svelte/icons/x';

  /**
   * Shared chrome for the fullscreen code-editor dialogs (agents.md editing and
   * agent-initiated editor requests). Mobile puts Close and Save in the header
   * so no footer row consumes vertical space; desktop keeps a footer with
   * Cancel and Save. Lazy-loads the CodeMirror editor with a retry-on-reopen
   * failure state.
   */
  let {
    open = $bindable(false),
    title,
    subtitle = null,
    hint = null,
    badge = null,
    error = null,
    saving = false,
    saveDisabled = false,
    saveLabel = 'Save',
    ready = true,
    language = null,
    editorKey = null,
    preserveMount = false,
    sessionSurface = false,
    value = $bindable(''),
    editorView = $bindable(null),
    toolbar = null,
    toolbarVisible = true,
    tabs = null,
    body = null,
    viewport = null,
    accessibleTitle = null,
    /** Render as an in-flow block instead of a fixed sheet (mobile session flow). */
    flow = false,
    /** Forwarded to the dialog portal; `disabled` keeps the content inline. */
    portalProps = undefined,
    onclose,
    onminimize,
    oninteractoutside = null,
    onsave,
    onkeydowncapture = null,
  }: {
    open?: boolean;
    title: string;
    /** Muted line under the title (path or agent message); full text on hover. */
    subtitle?: string | null;
    /** Second muted line, e.g. the will-create notice. */
    hint?: string | null;
    /** Header badge (detected language), desktop only. */
    badge?: string | null;
    /** Alert text: header row on mobile, footer-left on desktop. */
    error?: string | null;
    /** While true every control is disabled and Save reads "Saving…". */
    saving?: boolean;
    /** Extra save gate beside `saving`, e.g. content not loaded yet. */
    saveDisabled?: boolean;
    saveLabel?: string;
    /** While false the code editor stays unmounted, e.g. file still loading. */
    ready?: boolean;
    language?: EditorLanguage | null;
    /** Stable identity for the edited file; changes reset CodeMirror history. */
    editorKey?: string | null;
    /** Keep the dialog content and editor runtime mounted while hidden. */
    preserveMount?: boolean;
    /** Render as a session surface that leaves app navigation reachable. */
    sessionSurface?: boolean;
    value?: string;
    /** Live CodeMirror view, for toolbars that act on the selection. */
    editorView?: EditorView | null;
    /** Row between header and body, e.g. the tag-wrap toolbar. */
    toolbar?: Snippet | null;
    toolbarVisible?: boolean;
    tabs?: Snippet | null;
    /** Replaces the editor pane entirely, e.g. a structured form pane. */
    body?: Snippet | null;
    viewport?: 'desktop' | 'mobile' | null;
    accessibleTitle?: string | null;
    flow?: boolean;
    portalProps?: { to?: Element | string; disabled?: boolean };
    /** Every explicit close affordance and unhandled Escape route here; the consumer owns veto and confirm semantics. */
    onclose: () => void;
    onminimize?: () => void;
    /** Outside interaction policy. Defaults to the explicit close policy. */
    oninteractoutside?: (() => void) | null;
    onsave: () => void;
    /** Capture-phase keydown listener on the dialog, ahead of CodeMirror's own bindings. */
    onkeydowncapture?: ((event: KeyboardEvent) => void) | null;
  } = $props();

  // Lazy-loaded editor (CodeMirror + highlight.js), only fetched when the
  // dialog opens.
  let editorModule: typeof import('#lib/components/ExtensionCodeEditor.svelte') | null = $state(null);
  let editorLoadError = $state<string | null>(null);
  let contentEl = $state<HTMLElement | null>(null);

  $effect(() => {
    if (!open) {
      // A fresh open retries a previously failed chunk load.
      if (editorLoadError) editorLoadError = null;
      return;
    }
    if (body || editorModule || editorLoadError) return;
    void import('#lib/components/ExtensionCodeEditor.svelte')
      .then((mod) => {
        editorModule = mod;
      })
      .catch(() => {
        // A stale PWA chunk or offline load must not leave the dialog stuck on
        // the loading placeholder with no error state.
        editorLoadError = 'The editor failed to load. Close and reopen to retry.';
      });
  });

  $effect(() => {
    const el = contentEl;
    const handler = onkeydowncapture;
    if (!el || !handler) return;
    el.addEventListener('keydown', handler, { capture: true });
    return () => el.removeEventListener('keydown', handler, { capture: true });
  });

  // Session surfaces ignore Bits UI's global outside-dismiss path so a
  // navigation chip can receive its pointer event. Preserve the normal
  // outside policy with a small active-surface listener instead.
  $effect(() => {
    const el = contentEl;
    if (!sessionSurface || !open || !el || typeof document === 'undefined') return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || el.contains(target)) return;
      const targetElement = target instanceof Element ? target : target.parentElement;
      if (!targetElement) return;
      if (
        targetElement.closest(
          '[data-session-navigation], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="dialog-overlay"], [data-slot="context-menu-content"], [data-slot="dropdown-menu-content"], [data-slot="popover-content"]',
        )
      )
        return;
      const foregroundModal = document.querySelector<HTMLElement>(
        '[role="dialog"][aria-modal="true"][data-state="open"], [role="alertdialog"][aria-modal="true"][data-state="open"]',
      );
      if (foregroundModal && !foregroundModal.contains(target)) return;
      onInteractOutside(event);
    };
    document.addEventListener('pointerdown', handlePointerDown);
    return () => document.removeEventListener('pointerdown', handlePointerDown);
  });

  // A force-mounted editor can become visible after its host was hidden. Ask
  // CodeMirror to measure against the restored viewport instead of retaining
  // the hidden surface's zero-sized measurements.
  $effect(() => {
    if (!open || !editorView) return;
    queueMicrotask(() => editorView?.requestMeasure());
  });

  $effect(() => {
    if (!sessionSurface || !contentEl) return;
    contentEl.setAttribute('aria-modal', 'false');
  });

  /** Explicit Esc routes through `onclose` so the consumer can veto the close. */
  function onDismissAttempt(event: Event): void {
    event.preventDefault();
    onclose();
  }

  /** Outside interaction has a separate policy from explicit close affordances. */
  function onInteractOutside(event: Event): void {
    event.preventDefault();
    (oninteractoutside ?? onclose)();
  }

  function onOpenChange(next: boolean): void {
    if (!next) onclose();
  }
</script>

<Dialog.Root bind:open {onOpenChange}>
  <Dialog.Content
    showCloseButton={false}
    bind:ref={contentEl}
    forceMount={preserveMount}
    trapFocus={!sessionSurface}
    preventScroll={!sessionSurface}
    overlay={!sessionSurface}
    interactOutsideBehavior={sessionSurface ? 'ignore' : undefined}
    hidden={preserveMount && !open}
    inert={preserveMount && !open ? true : undefined}
    onOpenAutoFocus={(event) => {
      if (!sessionSurface || flow || !editorView) return;
      event.preventDefault();
      editorView.focus();
    }}
    onEscapeKeydown={onDismissAttempt}
    {onInteractOutside}
    {portalProps}
    class="top-0 left-0 flex h-dvh w-screen max-w-none translate-x-0 translate-y-0 flex-col gap-0 rounded-none p-0 {viewport === 'mobile'
      ? 'settings-mobile'
      : viewport === 'desktop'
        ? 'settings-desktop'
        : ''} {sessionSurface
      ? flow
        ? 'relative top-auto left-auto z-20 h-full max-h-none w-full'
        : 'z-20 max-md:top-[var(--pimote-mobile-surface-top)] max-md:h-[calc(100dvh-var(--pimote-mobile-surface-top))] sm:max-w-none md:top-[calc(var(--pimote-session-surface-top,3rem)+0.75rem)] md:bottom-[calc(var(--pimote-session-surface-bottom,3.5rem)+0.75rem)] md:left-1/2 md:h-auto md:max-h-none md:w-[min(96vw,1280px)] md:max-w-[min(96vw,1280px)] md:-translate-x-1/2'
      : 'z-50 sm:top-1/2 sm:left-1/2 sm:h-[min(92dvh,960px)] sm:w-[min(96vw,1280px)] sm:max-w-[min(96vw,1280px)] sm:-translate-x-1/2 sm:-translate-y-1/2 sm:rounded-xl'}"
  >
    {#if accessibleTitle}
      <Dialog.Title class="sr-only">{accessibleTitle}</Dialog.Title>
      <Dialog.Description class="sr-only">Edit and save each file independently.</Dialog.Description>
    {/if}
    <form
      onsubmit={(event) => {
        event.preventDefault();
        onsave();
      }}
      class="flex h-full min-h-0 flex-col"
    >
      <header
        class="bg-background/95 z-10 flex shrink-0 flex-col gap-1 border-b px-3 py-2 backdrop-blur sm:px-5 sm:py-3"
        style="padding-top: max(0.5rem, env(safe-area-inset-top));"
      >
        <div class="flex items-center gap-2">
          <Button
            variant="ghost"
            size="icon"
            type="button"
            class={viewport === 'desktop' ? 'hidden' : viewport === 'mobile' ? 'h-11 px-3' : 'size-11 sm:hidden'}
            aria-label="Close editor"
            disabled={saving}
            onclick={onclose}
          >
            {#if viewport === 'mobile'}Close{:else}<X class="size-5" />{/if}
          </Button>
          <div class="min-w-0 flex-1 text-center sm:text-left">
            <div class="truncate text-base font-semibold sm:overflow-visible sm:break-words sm:whitespace-normal">{title}</div>
            {#if subtitle}
              <div class="text-muted-foreground truncate text-xs" title={subtitle}>{subtitle}</div>
            {/if}
            {#if hint}
              <div class="text-muted-foreground text-xs">{hint}</div>
            {/if}
          </div>
          {#if badge}
            <Badge variant="outline" class="hidden shrink-0 whitespace-nowrap sm:inline-flex">{badge}</Badge>
          {/if}
          {#if onminimize}
            <Button
              variant="ghost"
              type="button"
              class="size-11 shrink-0 sm:h-8 sm:w-auto sm:px-3"
              aria-label="Minimize editor"
              title="Minimize editor"
              disabled={saving}
              onclick={onminimize}
            >
              <ChevronDown class="size-5" />
              <span class="hidden sm:inline">Minimize</span>
            </Button>
          {/if}
          {#if viewport !== 'desktop'}
            <Button type="submit" class={viewport === 'mobile' ? 'h-11' : 'h-11 sm:hidden'} disabled={saving || saveDisabled}>
              {saving ? 'Saving…' : saveLabel}
            </Button>
          {/if}
        </div>
        {#if error}
          <p class="text-destructive text-sm break-words sm:hidden" role="alert">{error}</p>
        {/if}
      </header>

      {#if tabs}
        {@render tabs()}
      {/if}

      {#if toolbar && toolbarVisible}
        <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-4 py-2 sm:px-5">
          {@render toolbar()}
        </div>
      {/if}

      <div class="flex min-h-0 flex-1 flex-col overflow-hidden pb-[env(safe-area-inset-bottom)] sm:pb-0">
        {#if body}
          {@render body()}
        {:else if editorModule && ready}
          {#key editorKey}
            <editorModule.default bind:value bind:editorView {language} />
          {/key}
        {:else}
          <div class="flex h-full items-center justify-center">
            {#if editorLoadError}
              <span class="text-destructive text-sm">{editorLoadError}</span>
            {:else if error}
              <span class="text-destructive text-sm">The file could not be loaded.</span>
            {:else}
              <span class="text-muted-foreground text-sm">Loading editor…</span>
            {/if}
          </div>
        {/if}
      </div>

      {#if viewport !== 'mobile'}
        <footer
          class="bg-background/95 z-10 shrink-0 gap-2 border-t px-5 py-3 backdrop-blur {viewport === 'desktop'
            ? 'flex items-center justify-end'
            : 'hidden sm:flex sm:items-center sm:justify-end'}"
          style="padding-bottom: max(0.75rem, env(safe-area-inset-bottom));"
        >
          {#if error}
            <p class="text-destructive mr-auto min-w-0 truncate text-sm" role="alert">{error}</p>
          {/if}
          <Button variant="outline" type="button" disabled={saving} onclick={onclose}>Cancel</Button>
          <Button type="submit" disabled={saving || saveDisabled}>
            {saving ? 'Saving…' : saveLabel}
          </Button>
        </footer>
      {/if}
    </form>
  </Dialog.Content>
</Dialog.Root>
