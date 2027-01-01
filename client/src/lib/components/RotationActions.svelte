<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import CalendarPlus from '@lucide/svelte/icons/calendar-plus';
  import Check from '@lucide/svelte/icons/check';
  import Clock from '@lucide/svelte/icons/clock';
  import Copy from '@lucide/svelte/icons/copy';
  import Plus from '@lucide/svelte/icons/plus';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { newConversationInWorkspace } from '#lib/stores/conversation-registry.svelte.js';
  import { listConversationInvitees } from './conversation-invitees.js';
  import type { Entry } from './rotation-view.js';

  let {
    entry,
    dismiss,
    invite,
    confirmDelete,
    followUp,
    parking,
  }: {
    entry: Entry;
    dismiss: () => void;
    invite: (users: string[]) => void;
    confirmDelete: () => void;
    followUp: () => void;
    parking: () => void;
  } = $props();
  const id = $derived(entry.id);
  const durable = $derived(entry.conversation.durable || entry.row?.durable);
  const itemClass = 'h-11 w-full cursor-pointer justify-start gap-3 hover:bg-popover-foreground/12 focus-visible:bg-popover-foreground/12';
  let copied = $state('');
  let error = $state('');

  async function copy(field: string, text: string) {
    error = '';
    try {
      await navigator.clipboard.writeText(text);
      copied = field;
    } catch {
      error = `Could not copy ${field}.`;
    }
  }
</script>

{#snippet copyField(field: string, text: string)}
  <Button variant="ghost" class={itemClass} onclick={() => void copy(field, text)}>
    {#if copied === field}<Check /> Copied {field}{:else}<Copy /> Copy {field}{/if}
  </Button>
{/snippet}

{#each entry.archives as choice (JSON.stringify(choice.action))}
  <Button
    variant="ghost"
    class={itemClass}
    onclick={() => {
      void rotation.act(choice.action);
      dismiss();
    }}
  >
    <Archive />{choice.label}
  </Button>
{/each}
{#if !entry.archived && !durable && hasConversationFeature(entry.conversation, 'sharedChat')}
  {#await listConversationInvitees(id).catch(() => []) then users}
    {#if users.length}
      <Button variant="ghost" class={itemClass} onclick={() => invite(users)}><UserPlus /> Invite to chat</Button>
    {/if}
  {/await}
{/if}
{#if !durable && entry.row && entry.conversation.workspacePath}
  <Button
    variant="ghost"
    class={itemClass}
    onclick={() => {
      void newConversationInWorkspace(id);
      dismiss();
    }}
  >
    <Plus /> New conversation here
  </Button>
{/if}
{#if entry.row}
  {#if !durable}<Button variant="ghost" class={itemClass} onclick={followUp}><CalendarPlus /> Schedule follow-up</Button>{/if}
  <Button variant="ghost" class={itemClass} onclick={parking}>
    <Clock />
    {entry.row.followUp ? 'Cancel schedule and unpark' : entry.row.park ? 'Unpark conversation' : 'Park conversation…'}
  </Button>
{/if}
<Button
  variant="ghost"
  class={itemClass}
  onclick={() => {
    rotation.close(id);
    dismiss();
  }}
>
  <X /> Close conversation
</Button>
<div class="border-border my-1 border-t"></div>
{@render copyField('conversation ID', entry.id)}
{#if entry.conversation.sessionFile}{@render copyField('Pi session file', entry.conversation.sessionFile)}{/if}
{#if error}<p role="alert" class="text-destructive px-2">{error}</p>{/if}
{#if !durable && entry.row && !entry.row.task && hasConversationFeature(entry.conversation, 'delete')}
  <Button variant="ghost" class="{itemClass} text-destructive hover:text-destructive" onclick={confirmDelete}><Trash2 /> Delete conversation</Button>
{/if}
