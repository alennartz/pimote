<script lang="ts">
  import type { FileAttachment } from '@pimote/shared';
  import FileText from '@lucide/svelte/icons/file-text';
  import X from '@lucide/svelte/icons/x';
  import { fileSize } from '#lib/draft-files.svelte.js';

  let { file, remove }: { file: FileAttachment; remove?: () => void } = $props();
</script>

<div class="bg-secondary border-border flex max-w-full shrink-0 items-center gap-2 rounded-xl border px-3 py-2 text-xs" title={file.path}>
  <FileText class="text-muted-foreground size-4 shrink-0" />
  <span class="truncate font-medium">{file.name}</span>
  <span class="text-muted-foreground shrink-0">{fileSize(file.bytes)}</span>
  {#if remove}
    <button type="button" class="text-muted-foreground hover:bg-accent rounded-lg p-2" aria-label="Remove {file.name}" onclick={remove}><X class="size-4" /></button>
  {/if}
</div>
