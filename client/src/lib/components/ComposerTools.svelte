<script lang="ts">
  import Plus from '@lucide/svelte/icons/plus';
  import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '#lib/components/ui/dropdown-menu/index.js';
  import ModelPicker from './ModelPicker.svelte';
  import ThinkingPicker from './ThinkingPicker.svelte';

  let {
    disabled,
    onimages,
    oninsert,
  }: {
    disabled: boolean;
    onimages: (files: File[]) => void;
    oninsert: (prefix: '/' | '@') => void;
  } = $props();
  let picker: HTMLInputElement;
  let pendingPrefix: '/' | '@' | undefined;

  function restoreFocus(event: Event) {
    if (!pendingPrefix) return;
    event.preventDefault();
    oninsert(pendingPrefix);
    pendingPrefix = undefined;
  }
</script>

<div class="flex max-w-full min-w-0 flex-[1_1_12rem] items-center gap-0.5">
  <input
    bind:this={picker}
    hidden
    type="file"
    multiple
    accept="image/*"
    onchange={() => {
      if (picker.files) onimages(Array.from(picker.files));
      picker.value = '';
    }}
  />
  <DropdownMenu>
    <DropdownMenuTrigger
      class="hover:bg-accent text-foreground flex size-8 shrink-0 items-center justify-center rounded-md"
      {disabled}
      title="Add context"
      aria-label="Add context"
    >
      <Plus class="size-4.5" />
    </DropdownMenuTrigger>
    <DropdownMenuContent side="top" align="start" onCloseAutoFocus={restoreFocus}>
      <DropdownMenuItem onSelect={() => picker.click()}>Attach image</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => (pendingPrefix = '@')}>Add file</DropdownMenuItem>
      <DropdownMenuItem onSelect={() => (pendingPrefix = '/')}>Slash commands</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>
  <ModelPicker />
  <ThinkingPicker />
</div>
