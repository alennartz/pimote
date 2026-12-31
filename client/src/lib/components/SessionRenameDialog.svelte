<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import type { Snippet } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { connection } from '#lib/stores/connection.svelte.js';

  interface Props {
    sessionId: string | null | undefined;
    workspacePath: string | null | undefined;
    sessionName?: string | null;
    displayName: string;
    children: Snippet<[{ openRenameDialog: () => void }]>;
  }

  let { sessionId, workspacePath, sessionName = null, displayName, children }: Props = $props();

  let open = $state(false);
  let renameValue = $state('');
  let renaming = $state(false);

  function openRenameDialog() {
    if (!sessionId || !workspacePath) return;
    renameValue = sessionName ?? '';
    open = true;
  }

  async function renameSession() {
    const name = renameValue.trim();
    if (!sessionId || !workspacePath || !name || renaming) return;

    renaming = true;
    try {
      await connection.send({
        type: 'rename_session',
        workspacePath,
        sessionId,
        name,
      });
      open = false;
    } catch (e) {
      console.error('Failed to rename session:', e);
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
        void renameSession();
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
