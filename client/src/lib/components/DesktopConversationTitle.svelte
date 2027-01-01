<script lang="ts">
  import { connection } from '#lib/stores/connection.svelte.js';

  let {
    displayName,
    conversationId,
    workspacePath,
    conversationName,
  }: {
    displayName: string;
    conversationId: string;
    workspacePath: string;
    conversationName?: string | null;
  } = $props();

  let editing = $state(false);
  let saving = $state(false);
  let error = $state(false);

  async function save(value: string) {
    editing = false;
    const name = value.trim();
    if (!name || name === (conversationName ?? displayName)) return;
    saving = true;
    try {
      const response = await connection.send({ type: 'rename_conversation', conversationId, workspacePath, name });
      error = !response.success;
    } catch {
      error = true;
    } finally {
      saving = false;
    }
  }
</script>

{#if editing}
  <input
    aria-label="Conversation name"
    class="border-primary bg-card text-foreground min-w-0 rounded-md border px-1.5 py-1 font-semibold outline-none"
    value={conversationName ?? displayName}
    maxlength={120}
    size={Math.max(20, displayName.length)}
    {@attach (field) => {
      field.focus();
      field.select();
    }}
    onkeydown={(event) => {
      if (event.isComposing || (event.key !== 'Escape' && event.key !== 'Enter')) return;
      event.preventDefault();
      event.stopPropagation();
      if (event.key === 'Escape') event.currentTarget.value = '';
      event.currentTarget.blur();
    }}
    onblur={(event) => void save(event.currentTarget.value)}
  />
{:else}
  <button
    type="button"
    class="text-foreground hover:bg-accent min-w-0 cursor-text truncate rounded-md px-1.5 py-1 text-left font-semibold"
    title={`Rename conversation: ${displayName}`}
    disabled={saving || !conversationId || !workspacePath}
    onclick={() => {
      error = false;
      editing = true;
    }}
  >
    {displayName}
  </button>
  {#if error}<span role="alert" class="text-destructive text-xs">Rename failed</span>{/if}
{/if}
