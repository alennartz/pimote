<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { tick } from 'svelte';
  import { guardHostDraft } from '#lib/host/drafts.svelte.js';
  import { Tabs } from 'bits-ui';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import CodeEditorDialog from '#lib/components/CodeEditorDialog.svelte';
  import { inferLanguageFromPath } from '#lib/editor-language.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { isValidTagName, wrapWithTag } from '#lib/tag-wrap.js';
  import type { EditorView } from '@codemirror/view';
  import TagIcon from '@lucide/svelte/icons/tag';

  const language = $derived(inferLanguageFromPath(fileEditorStore.path ?? ''));
  let editorView = $state<EditorView | null>(null);

  let tagInputVisible = $state(false);
  let tagName = $state('');
  let tagInputEl = $state<HTMLInputElement | null>(null);
  let confirmDiscardOpen = $state(false);
  guardHostDraft(() => fileEditorStore.dirty);

  $effect(() => {
    fileEditorStore.path;
    tagInputVisible = false;
    tagName = '';
    confirmDiscardOpen = false;
  });

  let canWrap = $derived(isValidTagName(tagName));

  function toggleTagInput(): void {
    tagInputVisible = !tagInputVisible;
    if (tagInputVisible) void focusTagInput();
  }

  async function focusTagInput(): Promise<void> {
    await tick();
    if (!isMobileViewport()) tagInputEl?.focus();
  }

  /** Wraps the editor's current selection with `tag` (block-insert at a cursor). */
  function applyWrap(tag: string): void {
    const view = editorView;
    if (!view || !isValidTagName(tag)) return;
    const { from, to } = view.state.selection.main;
    const result = wrapWithTag(view.state.doc.toString(), from, to, tag);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: result.text },
      selection: { anchor: result.from, head: result.to },
    });
  }

  function onTagInputKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    applyWrap(tagName);
  }

  // Capture phase so the shortcut is consumed before CodeMirror's own
  // Mod-Shift-g binding (find previous) can also act on it.
  function onShortcutKeydown(event: KeyboardEvent): void {
    if (event.key.toLowerCase() !== 'g' || !event.ctrlKey || !event.shiftKey) return;
    event.preventDefault();
    event.stopPropagation();
    tagInputVisible = true;
    void focusTagInput();
  }

  /** Close request (X, Cancel, Esc, overlay-click): unsaved edits must be confirmed first. */
  function requestClose(): void {
    if (fileEditorStore.saving) return;
    if (fileEditorStore.dirty) {
      confirmDiscardOpen = true;
      return;
    }
    fileEditorStore.close();
  }

  function discardAndClose(): void {
    confirmDiscardOpen = false;
    fileEditorStore.close();
  }
</script>

<CodeEditorDialog
  bind:open={fileEditorStore.open}
  title={fileEditorStore.title}
  subtitle={fileEditorStore.resolvedPath ?? fileEditorStore.path}
  hint={fileEditorStore.loaded && !fileEditorStore.exists ? (fileEditorStore.tabbed ? 'New file — edit to create it on save.' : 'New file — it will be created on save.') : null}
  error={fileEditorStore.error}
  saving={fileEditorStore.saving}
  saveDisabled={!fileEditorStore.canSave}
  saveLabel={fileEditorStore.tabbed ? 'Save all' : 'Save'}
  ready={fileEditorStore.loaded}
  {language}
  editorKey={fileEditorStore.path}
  toolbarVisible={language === 'markdown' && fileEditorStore.loaded}
  bind:value={fileEditorStore.content}
  bind:editorView
  onkeydowncapture={language === 'markdown' ? onShortcutKeydown : null}
  onclose={requestClose}
  onsave={() => void fileEditorStore.save()}
>
  {#snippet tabs()}
    {#if fileEditorStore.tabbed}
      <Tabs.Root
        class="min-w-0 shrink-0 border-b"
        value={fileEditorStore.path ?? ''}
        onValueChange={(path) => void fileEditorStore.select(path)}
        activationMode="manual"
        disabled={fileEditorStore.saving}
      >
        <ScrollArea orientation="horizontal" viewportProps={{ tabindex: -1 }}>
          <Tabs.List aria-label="Workspace instructions" class="flex gap-1 px-3 py-1 sm:px-5">
            {#each fileEditorStore.files as file (file.path)}
              <Tabs.Trigger
                type="button"
                value={file.path}
                title={file.path}
                class="text-muted-foreground hover:bg-surface-hover hover:text-foreground data-[state=active]:bg-secondary data-[state=active]:text-secondary-foreground focus-visible:ring-ring inline-flex h-11 shrink-0 items-center gap-2 rounded-md px-3 text-sm font-medium whitespace-nowrap focus-visible:ring-2 sm:h-9"
              >
                {file.name}
                {#if file.dirty}<span class="bg-primary size-1.5 rounded-full" aria-label="Unsaved changes"></span>{/if}
              </Tabs.Trigger>
            {/each}
          </Tabs.List>
        </ScrollArea>
      </Tabs.Root>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    <Button variant="outline" size="sm" type="button" aria-label="Wrap selection with a tag" aria-expanded={tagInputVisible} onclick={toggleTagInput}>
      <TagIcon class="size-4" />
      Tag
    </Button>
    {#if tagInputVisible}
      <Input bind:value={tagName} bind:ref={tagInputEl} aria-label="Tag name" placeholder="tag" class="h-8 w-28" onkeydown={onTagInputKeydown} />
      <Button size="sm" type="button" disabled={!canWrap || !editorView} onclick={() => applyWrap(tagName)}>Wrap</Button>
    {/if}
  {/snippet}
</CodeEditorDialog>

<Dialog.Root bind:open={confirmDiscardOpen}>
  <Dialog.Content showCloseButton={false} overlayClass="z-[60]" class="z-[60]">
    <Dialog.Header>
      <Dialog.Title>Discard unsaved changes?</Dialog.Title>
      <Dialog.Description>Your edits have not been saved.</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (confirmDiscardOpen = false)}>Keep editing</Button>
      <Button variant="destructive" onclick={discardAndClose}>Discard</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
