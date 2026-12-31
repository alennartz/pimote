<script lang="ts">
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let message = $state('');
  let busy = $state(false);
  let error = $state('');
  let input: HTMLTextAreaElement;

  async function schedule() {
    if (busy || !message.trim()) return;
    busy = true;
    error = '';
    if (await rotation.act({ op: 'follow_up', conversationId: entry.id, message: message.trim() })) {
      dismiss();
    } else {
      busy = false;
      error = rotation.error || 'Could not schedule follow-up.';
    }
  }
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open && !busy) dismiss();
  }}
>
  <Dialog.Content
    showCloseButton={false}
    onOpenAutoFocus={(event) => {
      event.preventDefault();
      input.focus();
    }}
  >
    <Dialog.Header>
      <Dialog.Title>Schedule follow-up</Dialog.Title>
      <Dialog.Description class="break-words">A new conversation in {entry.conversation.workspaceName} will start when “{entry.name}” is archived.</Dialog.Description>
    </Dialog.Header>
    <textarea
      bind:this={input}
      bind:value={message}
      aria-label="Follow-up prompt"
      placeholder="What should the next conversation do?"
      class="border-input focus-visible:ring-ring min-h-28 w-full resize-y rounded-md border bg-transparent p-3 text-base focus-visible:ring-2 focus-visible:outline-none sm:text-sm"
      disabled={busy}
      maxlength={32000}
      onkeydown={(event) => {
        if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
          event.preventDefault();
          void schedule();
        }
      }}></textarea>
    {#if error}<p role="alert" class="text-destructive">{error}</p>{/if}
    <Dialog.Footer>
      <Button variant="outline" disabled={busy} onclick={dismiss}>Cancel</Button>
      <Button disabled={busy || !message.trim()} onclick={schedule}>Schedule</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
