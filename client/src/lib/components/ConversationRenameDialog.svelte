<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import type { Snippet } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  interface Props {
    conversationId: string | null | undefined;
    workspacePath: string | null | undefined;
    conversationName?: string | null;
    displayName: string;
    children: Snippet<[{ openRenameDialog: () => void }]>;
  }

  let { conversationId, workspacePath, conversationName = null, displayName, children }: Props = $props();

  let open = $state(false);
  let renameValue = $state('');
  let renaming = $state(false);

  function openRenameDialog() {
    if (!conversationId || !workspacePath) return;
    renameValue = conversationName ?? '';
    open = true;
  }

  async function renameConversation() {
    const name = renameValue.trim();
    if (!conversationId || !workspacePath || !name || renaming) return;

    renaming = true;
    try {
      await connection.send({
        type: 'rename_conversation',
        workspacePath,
        conversationId,
        name,
      });
      open = false;
    } catch (e) {
      console.error('Failed to rename conversation:', e);
    } finally {
      renaming = false;
    }
  }
</script>

{@render children({ openRenameDialog })}

<Dialog.Root bind:open>
  <Dialog.Content showCloseButton={false}>
    <Dialog.Header>
      <Dialog.Title>Rename conversation</Dialog.Title>
      <Dialog.Description>Give this conversation a clearer name in the sidebar.</Dialog.Description>
    </Dialog.Header>
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        void renameConversation();
      }}
    >
      <Input bind:value={renameValue} placeholder={displayName} autofocus={!isMobileViewport()} maxlength={120} />
      <Dialog.Footer>
        <Button variant="outline" type="button" onclick={() => (open = false)} disabled={renaming}>Cancel</Button>
        <Button type="submit" disabled={renaming || renameValue.trim().length === 0}>Rename</Button>
      </Dialog.Footer>
    </form>
  </Dialog.Content>
</Dialog.Root>
