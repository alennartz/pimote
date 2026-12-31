<script lang="ts">
  import { ArrowLeft, Ellipsis, MessagesSquare, Network } from '@lucide/svelte';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import { desktopPanes } from '#lib/desktop-panes.svelte.js';
  import type { MobileConversationNavigation } from '#lib/mobile-conversation-navigation.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { downloadUi } from '#lib/stores/download-ui.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { updateStore } from '#lib/stores/update.svelte.js';
  import { getRestoreModeLabel } from '#lib/restore-status.js';
  import ConversationActions from './ConversationActions.svelte';
  import ConversationDrawer from './ConversationDrawer.svelte';
  import TeamPane from './TeamPane.svelte';

  let { navigation, viewportHeight = '100dvh' }: { navigation?: MobileConversationNavigation; viewportHeight?: string } = $props();
  const rootId = $derived(conversationRegistry.viewedConversationId);
  const hierarchy = $derived(rootId ? conversationRegistry.subagentRoots[rootId] : null);
  const unread = $derived(hierarchy?.boards.unread ?? 0);
  const unreadId = $props.id();
  const hasDownloads = $derived(Boolean(conversationRegistry.viewed?.downloads.length));
  const restoring = $derived(conversationRegistry.viewedConversation?.isRestoring);
  const hasBoard = $derived(Boolean(hierarchy?.boards.teams.length));
  const teamOpen = $derived(navigation ? navigation.screen === 'boards' || navigation.screen === 'agents' : desktopPanes.rightOpen);
  const icon =
    'text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring relative grid size-8 shrink-0 place-items-center rounded-md outline-none focus-visible:ring-2 max-md:size-11';
  let actionsOpen = $state(false);
  let dismissedOutside = false;
  let teamTrigger: HTMLButtonElement | undefined = $state();

  function changeActions(open: boolean) {
    if (!navigation) actionsOpen = open;
    else if (open) navigation.open('conversation');
    else navigation.close();
  }

  function openTeam() {
    if (navigation) navigation.open('boards');
    else desktopPanes.toggleRight();
  }

  $effect(() => {
    if (navigation && (!navigation.ready || teamOpen)) return;
    if (rootId && hasDownloads && downloadUi.takeDownloadInboxOpenRequest(rootId)) changeActions(true);
  });

  $effect(() => {
    if (navigation && teamOpen && hierarchy?.ready && !hierarchy.nodes.length) navigation.close();
  });
</script>

{#snippet actionsIcon()}
  <Ellipsis class="size-[18px] max-md:size-5" />
  {#if connection.phase !== 'ready' || restoring}
    <span
      class="bg-status-reconnecting absolute top-1 right-1 size-2 rounded-full"
      title={restoring ? (getRestoreModeLabel(conversationRegistry.viewedConversation?.restoreMode) ?? 'Restoring') : connection.phaseLabel}
    ></span>
  {:else if hasDownloads || updateStore.showMarker}
    <span class="bg-primary absolute top-1 right-1 size-1.5 rounded-full" aria-hidden="true"></span>
  {/if}
{/snippet}

{#if navigation}
  <Dialog.Root bind:open={() => navigation?.screen === 'conversation', changeActions}>
    <Dialog.Trigger class={icon} aria-label="Conversation actions" title="Conversation actions">
      {@render actionsIcon()}
    </Dialog.Trigger>
    <ConversationDrawer {viewportHeight} onBack={() => navigation?.back()} title="Conversation actions">
      <div class="border-border flex min-h-13 shrink-0 items-center gap-2 border-b px-2 pt-[env(safe-area-inset-top)]">
        <button type="button" class={icon} aria-label="Back to chat" onclick={() => navigation?.close()}><ArrowLeft class="size-5" /></button>
        <span class="text-base font-semibold" aria-hidden="true">Conversation actions</span>
      </div>
      <ConversationActions onClose={() => changeActions(false)} />
    </ConversationDrawer>
  </Dialog.Root>
{:else}
  <Popover.Root bind:open={actionsOpen}>
    <Popover.Trigger class="{icon} aria-expanded:bg-accent aria-expanded:text-foreground" aria-label="Conversation actions" title="Conversation actions">
      {@render actionsIcon()}
    </Popover.Trigger>
    <Popover.Content
      aria-label="Conversation actions"
      side="bottom"
      align="end"
      sideOffset={6}
      collisionPadding={8}
      trapFocus={false}
      onInteractOutside={() => (dismissedOutside = true)}
      onCloseAutoFocus={(event) => {
        if (dismissedOutside) event.preventDefault();
        dismissedOutside = false;
      }}
      class="flex max-h-(--bits-popover-content-available-height) w-96 max-w-[calc(100vw-1rem)] flex-col overflow-hidden p-0 shadow-xl"
    >
      <ConversationActions desktop onClose={() => changeActions(false)} />
    </Popover.Content>
  </Popover.Root>
{/if}

{#if hierarchy?.nodes.length || teamOpen}
  <button
    type="button"
    bind:this={teamTrigger}
    class="{icon} aria-expanded:bg-accent aria-expanded:text-foreground"
    aria-label={hasBoard ? 'Subagent board' : 'All subagents'}
    title={hasBoard ? 'Subagent board' : 'All subagents'}
    aria-expanded={teamOpen}
    aria-describedby={unread ? unreadId : undefined}
    onclick={openTeam}
  >
    {#if hasBoard}<MessagesSquare class="size-[18px] max-md:size-5" />{:else}<Network class="size-[18px] max-md:size-5" />{/if}
    {#if unread}
      <span id={unreadId} class="sr-only">{unread} unread subagent board posts</span>
      <span
        class="bg-primary text-primary-foreground absolute -top-1 -right-1 min-w-4 rounded-full px-1 text-[10px] leading-4 font-semibold tabular-nums max-md:top-0 max-md:right-0"
        aria-hidden="true"
      >
        {unread > 99 ? '99+' : unread}
      </span>
    {/if}
  </button>
{/if}
{#if navigation && rootId}
  <Dialog.Root
    bind:open={
      () => teamOpen,
      (open) => {
        if (!open) navigation?.back();
      }
    }
  >
    <ConversationDrawer
      {viewportHeight}
      onBack={() => navigation?.back()}
      title={navigation.screen === 'agents' || !hasBoard ? 'All subagents' : 'Subagent board'}
      onReturnFocus={() => teamTrigger?.focus({ preventScroll: true })}
    >
      <TeamPane
        rootConversationId={rootId}
        agents={navigation.screen === 'agents'}
        onAgents={() => navigation?.open('agents')}
        onBack={() => navigation?.back()}
        onClose={() => navigation?.close()}
      />
    </ConversationDrawer>
  </Dialog.Root>
{/if}
