<script lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import { archivePark, type RotationPark } from '@pimote/shared';
  import Folder from '@lucide/svelte/icons/folder';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import Search from '@lucide/svelte/icons/search';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { getConversationDisplayName } from '#lib/conversation-summary.js';
  import CustomParking from './CustomParking.svelte';
  import type { Entry } from './rotation-view.js';

  let { entry, dismiss }: { entry: Entry; dismiss: () => void } = $props();
  let calendar = $state(false);
  let query = $state('');
  const selectedTasks = new SvelteSet<string>();
  const selectedConversations = new SvelteSet<string>();
  const tasks = $derived(rotation.snapshot.tasks.filter((task) => task.id !== entry.row?.task?.id && task.path !== entry.conversation.workspacePath));
  const parents = $derived(new Set(tasks.map((task) => task.id)));
  const conversations = $derived(
    rotation.snapshot.rows.flatMap((row) => {
      const conversation = conversationRegistry.conversations[row.conversationId];
      if (!conversation || row.archived || conversation.archived || row.durable || conversation.durable || row.conversationId === entry.id) return [];
      return [
        {
          id: row.conversationId,
          name: getConversationDisplayName(conversation) ?? conversation.workspaceName,
          primary: row.task?.name ?? row.workspacePath,
          parent: row.task && parents.has(row.task.id) ? row.task.id : undefined,
        },
      ];
    }),
  );
  type Conversation = (typeof conversations)[number];
  const groups = $derived(Map.groupBy(conversations, (conversation) => conversation.parent));
  const taskIds = $derived(tasks.filter((task) => selectedTasks.has(task.id)).map((task) => task.id));
  const conversationIds = $derived(
    conversations.filter((conversation) => selectedConversations.has(conversation.id) && !inherited(conversation)).map((conversation) => conversation.id),
  );
  const dependencies = $derived(archivePark(conversationIds, taskIds));
  const rowClass = 'hover:bg-accent has-checked:bg-muted flex h-11 cursor-pointer items-center gap-2.5 rounded-md px-2 md:h-9';
  const summary = $derived(
    [
      taskIds.length ? `${taskIds.length} task${taskIds.length === 1 ? '' : 's'}` : '',
      conversationIds.length ? `${conversationIds.length} conversation${conversationIds.length === 1 ? '' : 's'}` : '',
    ]
      .filter(Boolean)
      .join(' + '),
  );
  const search = $derived(query.trim().toLowerCase());
  function clearSearch(event: KeyboardEvent) {
    if (event.key !== 'Escape' || !query) return;
    event.preventDefault();
    event.stopPropagation();
    query = '';
  }
  function matches(item: { name: string; primary: string }) {
    return item.name.toLowerCase().includes(search) || item.primary.toLowerCase().includes(search);
  }
  function inherited(conversation: Conversation) {
    return conversation.parent !== undefined && selectedTasks.has(conversation.parent);
  }
  function toggleConversation(conversation: Conversation, checked: boolean) {
    if (conversation.parent && inherited(conversation)) {
      selectedTasks.delete(conversation.parent);
      for (const sibling of groups.get(conversation.parent) ?? []) selectedConversations.add(sibling.id);
    }
    if (checked) selectedConversations.add(conversation.id);
    else selectedConversations.delete(conversation.id);
  }
  function toggleTask(id: string, checked: boolean) {
    for (const child of groups.get(id) ?? []) selectedConversations.delete(child.id);
    if (checked) selectedTasks.add(id);
    else selectedTasks.delete(id);
  }
  function park(park: RotationPark) {
    void rotation.act({ op: 'park', conversationId: entry.id, park });
    dismiss();
  }
</script>

{#snippet conversationRow(conversation: Conversation)}
  <label title={conversation.primary} class={rowClass}>
    <input
      type="checkbox"
      checked={inherited(conversation) || selectedConversations.has(conversation.id)}
      class="accent-primary size-4 shrink-0"
      class:opacity-65={inherited(conversation)}
      onchange={(event) => toggleConversation(conversation, event.currentTarget.checked)}
    />
    <MessageSquare class="text-muted-foreground size-4 shrink-0" />
    <span class="truncate">{conversation.name}</span>
  </label>
{/snippet}

{#if !calendar && (tasks.length || conversations.length)}
  <div class="border-border mb-1 flex min-h-0 flex-col gap-2 border-b pb-3 max-md:mb-3">
    <div class="relative shrink-0">
      <Search class="text-muted-foreground pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2" />
      <Input type="search" aria-label="Find a task or conversation" placeholder="Find a task or conversation" class="h-11 pl-9 md:h-9" bind:value={query} onkeydown={clearSearch} />
    </div>
    <div
      style:--rows={tasks.length + conversations.length}
      class="h-[calc(var(--rows)*2.75rem)] max-h-[min(50dvh,24rem)] min-h-11 overflow-y-auto overscroll-contain md:h-[calc(var(--rows)*2.25rem)] md:max-h-84"
    >
      {#each tasks as task (task.id)}
        {@const children = groups.get(task.id) ?? []}
        {@const visible = matches(task) ? children : children.filter(matches)}
        {#if visible.length || matches(task)}
          <label title={task.primary} class="{rowClass} font-medium">
            <input
              type="checkbox"
              class="accent-primary size-4 shrink-0"
              checked={selectedTasks.has(task.id)}
              indeterminate={!selectedTasks.has(task.id) && children.some((child) => selectedConversations.has(child.id))}
              onchange={(event) => toggleTask(task.id, event.currentTarget.checked)}
            />
            <Folder class="text-primary size-4 shrink-0" />
            <span class="truncate">{task.name}</span>
          </label>
          {#if visible.length}
            <div class="border-border ml-4 border-l pl-2">
              {#each visible as conversation (conversation.id)}{@render conversationRow(conversation)}{/each}
            </div>
          {/if}
        {/if}
      {/each}
      {#each (groups.get(undefined) ?? []).filter(matches) as conversation (conversation.id)}{@render conversationRow(conversation)}{/each}
      {#if !tasks.some(matches) && !conversations.some(matches)}<p class="text-muted-foreground p-2 text-center">No matches</p>{/if}
    </div>
    <div class="flex shrink-0 items-center justify-between gap-2">
      <span class="text-muted-foreground text-sm" aria-live="polite">
        Until all selected are archived{#if summary}<span class="block text-xs">{summary}</span>{/if}
      </span>
      <Button class="h-12 px-6 md:h-9" disabled={!dependencies} onclick={() => dependencies && park(dependencies)}>Park</Button>
    </div>
  </div>
{/if}
<CustomParking bind:calendar onpark={park} />
