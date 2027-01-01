<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import { MAX_AGENT_ICON_BYTES } from '@pimote/shared';
  import { ChevronRight, MessageSquare, Pencil, RotateCcw, Settings2, Users, Upload } from '@lucide/svelte';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import AgentSettings from './AgentSettings.svelte';
  import { tick, untrack } from 'svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { homeNavigation } from '#lib/home/navigation.svelte.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { fileEditorStore } from '#lib/stores/file-editor.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { openConversation, type DirectoryEntry } from './directory.js';
  import ConversationEditor from './ConversationEditor.svelte';

  let { id, onClose }: { id?: string; onClose: () => void } = $props();
  let editing = $state(untrack(() => !id));
  let showSettings = $state(false);
  let busy = $state(false);
  let error = $state('');
  const team = $derived(conversationDirectory.teams.find((team) => team.id === id));
  const agent = $derived(conversationDirectory.agents.find((agent) => agent.id === id));
  const entry = $derived(team ?? agent);
  const teams = $derived(conversationDirectory.teams.filter((team) => team.members.some((member) => member.kind === 'agent' && member.id === id)));
  const title = $derived(!id ? 'New team' : !entry ? 'Conversation' : !editing ? entry.name : team ? 'Edit team' : 'Edit workspace affinity');

  let fileInput = $state<HTMLInputElement>();
  const iconActions = $derived([
    { label: 'Change icon', icon: Upload, disabled: busy, run: () => fileInput?.click() },
    ...(agent && conversationDirectory.agentIcons[agent.id] ? [{ label: 'Reset to default', icon: RotateCcw, disabled: busy, run: () => void saveIcon(null) }] : []),
  ]);
  async function saveIcon(file: File | null) {
    if (!agent || busy) return;
    busy = true;
    error = '';
    try {
      if (file && file.size > MAX_AGENT_ICON_BYTES) {
        throw new Error(`Choose an SVG file up to ${MAX_AGENT_ICON_BYTES / 1024} KB.`);
      }
      await conversationDirectory.saveAgentIcon(agent.id, file ? await file.text() : null);
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save Agent icon.';
    } finally {
      busy = false;
    }
  }

  async function open(entry: DirectoryEntry) {
    busy = true;
    error = '';
    try {
      await openConversation(entry);
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not open conversation.';
    } finally {
      busy = false;
    }
  }
  async function editSoul(path: string, name: string) {
    onClose();
    await tick();
    await fileEditorStore.openWorkspaceInstructions(path, name, true);
  }
</script>

<Dialog.Root
  open
  onOpenChange={(value) => {
    if (!value) onClose();
  }}
>
  <Dialog.Content
    class="max-md:top-auto max-md:bottom-0 max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none max-md:pb-[max(1rem,env(safe-area-inset-bottom))] sm:max-w-md"
  >
    <Dialog.Header class="flex-row items-center gap-3 pr-10">
      {#if agent && !editing}
        <ActionMenu label="Edit icon" items={iconActions} class="relative size-12 rounded-full">
          {#snippet trigger()}
            <AgentIcon id={agent.id} class="size-10 rounded-full" />
            <span class="bg-background text-foreground ring-border absolute right-0 bottom-0 grid size-5 place-items-center rounded-full ring-1"><Pencil class="size-3" /></span>
          {/snippet}
        </ActionMenu>
        <input
          type="file"
          class="hidden"
          accept=".svg,image/svg+xml"
          aria-label="Choose SVG icon"
          bind:this={fileInput}
          onchange={(event) => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = '';
            if (file) void saveIcon(file);
          }}
        />
      {/if}
      <div class="flex min-w-0 flex-col gap-1">
        <Dialog.Title class="wrap-anywhere">{title}</Dialog.Title>
        {#if agent && !editing}
          <Dialog.Description class="wrap-anywhere">@{agent.handle}{agent.description ? ' · ' + agent.description : ''}</Dialog.Description>
        {/if}
      </div>
    </Dialog.Header>
    {#if id && !entry}
      <p role="alert">{conversationDirectory.error || 'This conversation is unavailable.'}</p>
    {:else if editing}
      <ConversationEditor {team} {agent} {onClose} />
    {:else if entry}
      {#if error}<p class="text-destructive" role="alert">{error}</p>{/if}
      <div>
        {#if connection.publicConversationId(entry.id) !== conversationRegistry.viewedConversationId}
          <Button variant="ghost" class="min-h-10 w-full justify-start" disabled={busy} onclick={() => void open(entry)}><MessageSquare />Open conversation</Button>
        {/if}
        {#if agent?.workspacePath}
          {@const path = agent.workspacePath}
          <Button variant="ghost" class="min-h-10 w-full justify-start" onclick={() => (showSettings = true)}><Settings2 />Agent settings</Button>
          <Button variant="ghost" class="min-h-10 w-full justify-start" onclick={() => void editSoul(path, agent.name)}><Pencil />Edit SOUL.md</Button>
        {/if}
      </div>
      {#if team}
        <section>
          <div class="flex items-center justify-between border-b pl-2 font-semibold">
            Members
            <Button variant="ghost" size="icon" aria-label="Edit members" title="Edit members" onclick={() => (editing = true)}><Pencil /></Button>
          </div>
          {#each team.members as member (member.kind + ':' + member.id)}
            <button
              type="button"
              class="enabled:hover:bg-accent flex min-h-10 w-full items-center gap-2 rounded-lg px-2 text-left"
              disabled={member.kind !== 'agent' || !conversationDirectory.agents.some((agent) => agent.id === member.id)}
              onclick={() => (homeNavigation.dialog = { kind: 'manage', id: member.id })}
            >
              {#if member.kind === 'agent'}<AgentIcon id={member.id} />{/if}
              <span class="min-w-0 flex-1 truncate">{member.name}</span>
              <span class="text-muted-foreground max-w-1/2 truncate">@{member.handle}</span>
              {#if member.kind === 'agent'}<ChevronRight class="text-muted-foreground size-4 shrink-0" />{/if}
            </button>
          {/each}
        </section>
      {:else if teams.length}
        <section>
          <div class="mb-1 border-b p-2 font-semibold">Teams</div>
          {#each teams as group (group.id)}
            <Button variant="ghost" class="w-full justify-start" onclick={() => (homeNavigation.dialog = { kind: 'manage', id: group.id })}>
              <Users /><span class="truncate">{group.name}</span><ChevronRight class="ml-auto" />
            </Button>
          {/each}
        </section>
      {/if}
      <section>
        <div class="flex items-center justify-between border-b pl-2 font-semibold">
          Workspace affinity
          <Button variant="ghost" size="icon" aria-label="Edit workspace affinity" title="Edit workspace affinity" onclick={() => (editing = true)}><Pencil /></Button>
        </div>
        {#each entry.workspaces ?? [] as glob, i (i)}
          <div class="p-2 font-mono text-xs wrap-anywhere">{glob}</div>
        {:else}
          <Button variant="ghost" class="text-muted-foreground mt-1" onclick={() => (editing = true)}>Add workspace glob</Button>
        {/each}
      </section>
    {/if}
    {#if showSettings && id}
      <AgentSettings agentId={id} onClose={() => (showSettings = false)} />
    {/if}
  </Dialog.Content>
</Dialog.Root>
