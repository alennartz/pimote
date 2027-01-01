<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import { conversationEntry } from '#lib/agents/directory.js';
  import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
  import { ArrowLeft } from '@lucide/svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import ConversationControls from './ConversationControls.svelte';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { getConversationDisplayName, getWorkingDirectoryName } from '#lib/conversation-summary.js';
  import { conversationPrice } from '#lib/conversation-price.js';
  import { getHarnessLabel, hasConversationFeature } from '#lib/conversation-harness.js';
  import { conversationUsage } from '#lib/usage-summary.js';
  import { createDelayedIndicator } from '#lib/navigation-indicator.svelte.js';
  import { gitLabel } from '#lib/change-history/git-label.js';
  import ConversationChangesButton from '#lib/change-history/ConversationChangesButton.svelte';
  import CostBreakdownPopover from './CostBreakdownPopover.svelte';
  import DesktopConversationTitle from './DesktopConversationTitle.svelte';
  import ConversationRotationControls from './ConversationRotationControls.svelte';
  import BrowserLink from './BrowserLink.svelte';

  let { browserPreview = false }: { browserPreview?: boolean } = $props();
  const rootId = $derived(conversationRegistry.viewedConversationId);
  const conversation = $derived(conversationRegistry.viewedConversation);
  const activeChild = $derived(conversationRegistry.viewedSubagentAttachment);
  const entry = $derived(!activeChild && conversationEntry(rootId));
  const selectedChildPath = $derived(rootId ? conversationRegistry.getSelectedSubagentPath(rootId) : null);
  const conversationDisplayName = $derived(activeChild ? activeChild.path.join('/') : (getConversationDisplayName(conversation) ?? 'New conversation'));
  const workspace = $derived(conversationRegistry.viewed?.workspace);
  const directoryName = $derived(
    connection.managerLabel(conversation?.workspacePath) ?? getWorkingDirectoryName(conversation?.cwd, workspace) ?? (activeChild ? null : workspace?.name),
  );
  const task = $derived(
    activeChild
      ? undefined
      : conversation?.archivedTask
        ? { ...conversation.archivedTask, path: conversation.workspacePath }
        : rotation.snapshot.tasks.find((item) => item.path === conversation?.workspacePath),
  );
  const primaryName = $derived(getWorkingDirectoryName(task?.primary));
  const { totalCostUsd, breakdown, tokenBreakdown, tokenTotal } = $derived(conversationUsage(conversation, conversationRegistry.viewedSubagentNode));
  const price = $derived(conversationPrice(totalCostUsd, rotation.snapshot.costBands));

  const navigationIndicator = createDelayedIndicator(() => conversation?.isNavigatingTree ?? false);
  $effect(() => {
    navigationIndicator.update();
    return () => navigationIndicator.stop();
  });

  const activity = $derived(
    navigationIndicator.visible ? (conversation?.treeNavigationSummarizing ? 'Summarizing…' : 'Navigating…') : conversation?.isCompacting ? 'Compacting…' : null,
  );

  async function closeChildSurface(): Promise<void> {
    const id = rootId;
    if (!id || !selectedChildPath) return;
    await conversationRegistry.closeSubagentView(id, selectedChildPath);
    conversationRegistry.selectSubagentView(id, null);
  }

  const icon = 'hover:bg-accent hover:text-foreground relative flex size-8 shrink-0 items-center justify-center rounded-md transition-colors';
</script>

<div data-conversation-navigation class="text-muted-foreground @container relative z-30 shrink-0 text-[13px]">
  <div class="flex min-h-14 items-center gap-0.5 px-2 @max-[440px]:flex-wrap @max-[440px]:py-1 @2xl:gap-1 @2xl:px-[18px]">
    {#if activeChild}
      <button type="button" class={icon} title="Close child view" aria-label="Close child view" onclick={() => void closeChildSurface()}>
        <ArrowLeft class="size-4" />
      </button>
    {/if}
    <div class="flex max-w-[60%] min-w-0 items-center gap-1 @max-[440px]:max-w-[calc(100%-110px)] @max-[440px]:basis-full">
      {#if entry}
        <button type="button" class="hover:bg-accent hover:text-foreground shrink-0 rounded-md px-1.5 py-1" onclick={() => showWorkspaces({ kind: 'agents' })}>
          {'members' in entry ? 'Teams' : 'Agents'}
        </button>
        <span class="px-1 opacity-45" aria-hidden="true">/</span>
      {:else if task}
        {#if primaryName}
          <span class="max-w-[28%] truncate" title={task.primary}><span class="sr-only">Primary workspace: </span>{primaryName}</span>
          <span class="px-1 opacity-45" aria-hidden="true">/</span>
        {/if}
        <span class="max-w-[32%] truncate" title={task.path}><span class="sr-only">Task: </span>{task.name}</span>
        <span class="px-1 opacity-45" aria-hidden="true">/</span>
      {:else if directoryName && !conversation?.durable}
        <span class="max-w-[40%] shrink-0 truncate" title={conversation?.cwd ?? workspace?.path}>
          <span class="sr-only">{conversation?.cwd ? 'Working directory' : 'Workspace'}: </span>{directoryName}
        </span>
        <span class="px-1 opacity-45" aria-hidden="true">/</span>
      {/if}
      {#if entry}
        <button
          type="button"
          class="text-foreground hover:bg-accent truncate rounded-md px-1.5 py-1 font-semibold"
          aria-label="Manage {entry.name}"
          onclick={() => (homeNavigation.dialog = { kind: 'manage', id: entry.id })}
        >
          {#if !('members' in entry)}<AgentIcon id={entry.id} class="mr-1.5 inline-block size-4 align-text-bottom" />{/if}{entry.name}
        </button>
      {:else if activeChild || conversation?.durable || conversation?.archived}
        <span class="text-foreground truncate font-semibold" title={conversationDisplayName}>{conversationDisplayName}</span>
      {:else if conversation}
        {#key conversation.conversationId}
          <DesktopConversationTitle
            conversationId={conversation.conversationId}
            workspacePath={conversation.workspacePath}
            conversationName={conversation.conversationName}
            displayName={conversationDisplayName}
          />
        {/key}
      {/if}
    </div>
    {#if conversation && !conversation.durable}
      {#if conversation.archived}<span class="mx-1 text-xs">Archived</span>{/if}
      <span class="mx-1 max-w-32 truncate text-xs">{getHarnessLabel(conversation)}</span>
    {/if}
    {#if !conversation?.archived}
      {#key rootId}
        <ConversationRotationControls />
      {/key}
    {/if}
    <div class="flex-1"></div>
    {#if activity}
      <span role="status" class="flex shrink-0 items-center gap-1.5" title={activity}>
        <span class="bg-status-active size-2 animate-pulse rounded-full"></span>
        <span class="@max-2xl:sr-only">{activity}</span>
      </span>
    {/if}
    {#if price}
      <span
        class="mx-1 shrink-0 text-[15px] font-[640] tracking-tight whitespace-nowrap tabular-nums @2xl:mx-3"
        data-band={price.band}
        style:color={price.color}
        title={activeChild ? 'Child cost' : 'Total conversation cost'}
      >
        {#if activeChild}
          {price.label}
        {:else}
          <CostBreakdownPopover
            {totalCostUsd}
            {breakdown}
            {tokenBreakdown}
            contextLabel="Conversation"
            align="end"
            triggerLabel={`Conversation: ${price.label}. Show cost breakdown`}
            triggerClass="hover:bg-accent cursor-pointer rounded-md px-1 py-1"
          >
            {#snippet trigger()}{price.label}{/snippet}
          </CostBreakdownPopover>
        {/if}
      </span>
    {:else if tokenTotal !== undefined}
      <CostBreakdownPopover {totalCostUsd} {tokenBreakdown} contextLabel="Conversation" align="end" />
    {/if}
    {#if (!selectedChildPath || activeChild) && hasConversationFeature(conversation, 'changeHistory')}
      {#key conversation?.conversationId}
        <ConversationChangesButton desktop branch={gitLabel(conversation?.gitBranch, conversation?.gitScope)} workspace={directoryName ?? undefined} />
      {/key}
    {/if}
    {#if !conversation?.archived}
      {#if !browserPreview}<BrowserLink />{/if}
      {#key rootId}<ConversationControls />{/key}
    {/if}
  </div>
</div>
