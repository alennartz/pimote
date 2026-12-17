<script lang="ts">
  import { tick } from 'svelte';
  import type { EditorView } from '@codemirror/view';
  import Tag from '@lucide/svelte/icons/tag';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { inferLanguageFromPath } from '#lib/editor-language.js';
  import { isValidTagName, wrapWithTag } from '#lib/tag-wrap.js';
  import type { GlobalSettingsDraft, GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';

  let { file, store, mobile }: { file: GlobalSettingsDraft; store: GlobalSettingsStore; mobile: boolean } = $props();
  const language = $derived(file.kind === 'pimote' || file.kind === 'pi' ? 'json' : inferLanguageFromPath(file.path));
  let editorView = $state<EditorView | null>(null);
  let tagInputVisible = $state(false);
  let tagName = $state('');
  let tagInputEl = $state<HTMLInputElement | null>(null);

  async function showTagInput() {
    tagInputVisible = !tagInputVisible;
    await tick();
    if (tagInputVisible && !mobile) tagInputEl?.focus();
  }

  function applyWrap() {
    const view = editorView;
    if (!view || !isValidTagName(tagName)) return;
    const { from, to } = view.state.selection.main;
    const result = wrapWithTag(view.state.doc.toString(), from, to, tagName);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: result.text }, selection: { anchor: result.from, head: result.to } });
  }
</script>

{#if language === 'markdown'}
  <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-(--settings-pad) py-2">
    <Button variant="outline" size="sm" class="max-md:h-11" aria-expanded={tagInputVisible} onclick={showTagInput}><Tag />Tag</Button>
    {#if tagInputVisible}
      <Input
        bind:value={tagName}
        bind:ref={tagInputEl}
        aria-label="Tag name"
        placeholder="tag"
        class="h-8 w-28 max-md:h-11"
        onkeydown={(event) => {
          if (event.key === 'Enter') {
            event.preventDefault();
            applyWrap();
          }
        }}
      />
      <Button size="sm" class="max-md:h-11" disabled={!isValidTagName(tagName) || !editorView} onclick={applyWrap}>Wrap</Button>
    {/if}
  </div>
{/if}

{#await import('#lib/components/ExtensionCodeEditor.svelte')}
  <p class="text-muted-foreground m-auto">Loading editor…</p>
{:then editor}
  <editor.default
    {language}
    bind:value={
      () => file.draft,
      (value) => {
        file.showJson = true;
        store.edit(file.path, value);
      }
    }
    bind:editorView
  />
{:catch}
  <p role="alert" class="text-destructive m-auto">The editor failed to load. Reopen Settings to retry.</p>
{/await}
