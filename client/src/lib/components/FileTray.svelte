<script lang="ts">
  import { fileSize, type DraftFiles } from '#lib/draft-files.svelte.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import FileText from '@lucide/svelte/icons/file-text';
  import X from '@lucide/svelte/icons/x';

  let {
    files,
    input,
    retry,
    disabled = false,
  }: {
    files: DraftFiles;
    input: HTMLTextAreaElement | undefined;
    retry: () => void;
    disabled?: boolean;
  } = $props();

  function reveal(node: HTMLElement) {
    node.scrollIntoView?.({ block: 'nearest', inline: 'nearest' });
  }

  function thumbnail(node: HTMLImageElement, file: File) {
    const url = URL.createObjectURL(file);
    node.src = url;
    return { destroy: () => URL.revokeObjectURL(url) };
  }
</script>

{#each files.items as item (item)}
  {@const file = item.file}
  <div
    class="bg-background border-border relative flex h-15 shrink-0 items-center gap-2 overflow-hidden rounded-xl border pr-1 pl-2.5 text-xs"
    class:border-destructive={!!item.error}
  >
    {#if item.image}
      <img use:thumbnail={file} alt="Staged" class="size-10 rounded-lg object-cover" />
    {:else}
      <FileText class="text-muted-foreground size-5" />
    {/if}
    <div class="max-w-40 min-w-0">
      {#if item.paste}
        <Dialog.Root>
          <Dialog.Trigger class="block max-w-full cursor-pointer truncate font-medium hover:underline" title="Preview {file.name}">{file.name}</Dialog.Trigger>
          <Dialog.Content class="max-w-[min(44rem,95vw)]">
            <Dialog.Title>{file.name}</Dialog.Title>
            <Dialog.Description>{item.paste.lines} {item.paste.lines === 1 ? 'line' : 'lines'} · {fileSize(file.size)}</Dialog.Description>
            <pre class="bg-secondary max-h-[60dvh] min-w-0 overflow-auto rounded-lg p-3 text-xs wrap-anywhere whitespace-pre-wrap">{item.paste.text}</pre>
          </Dialog.Content>
        </Dialog.Root>
      {:else}
        <div class="truncate font-medium" title={file.name}>{file.name}</div>
      {/if}
      <div class="text-muted-foreground mt-0.5" role="status">
        {#if item.error}
          <span use:reveal class="text-destructive">{item.error}</span>
          {#if !files.tooLarge}<button type="button" class="text-(--link) underline" disabled={disabled || files.busy} onclick={retry}>Retry</button>{/if}
        {:else if item.progress !== undefined}
          Uploading · {item.progress}%
        {:else}
          {#if item.paste}{item.paste.lines} {item.paste.lines === 1 ? 'line' : 'lines'} ·
          {/if}{fileSize(file.size)}
        {/if}
      </div>
    </div>
    {#if files.busy}
      {#if item.progress !== undefined}
        <button use:reveal type="button" class="p-2 text-(--link)" onclick={() => files.cancel()}>Cancel</button>
        <div class="bg-primary absolute bottom-0 left-0 h-0.5" style:width="{item.progress}%"></div>
      {/if}
    {:else}
      {#if item.paste && input}
        <button type="button" class="py-2 text-(--link) hover:underline" {disabled} onclick={() => input && files.inline(item, input)}>Paste inline</button>
      {/if}
      <button type="button" class="text-muted-foreground hover:bg-accent rounded-lg p-2" {disabled} aria-label="Remove {file.name}" onclick={() => files.remove(item)}>
        <X class="size-4" />
      </button>
    {/if}
  </div>
{/each}
