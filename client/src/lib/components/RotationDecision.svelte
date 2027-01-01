<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import FoldVertical from '@lucide/svelte/icons/fold-vertical';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import { hasConversationFeature } from '#lib/conversation-harness.js';
  import { isConversationOpenCancelledResponse } from '#lib/conversation-open-response.js';
  import ConversationChangesButton from '#lib/change-history/ConversationChangesButton.svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { newConversationInWorkspace, conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { compactConversation, completionActionId, doneRevision, type Entry, type View } from './rotation-view.js';

  let { view }: { view: View } = $props();
  const done = $derived(
    view.current &&
      (view.current.agentChat || (view.current.archives.length && !view.current.archives[0].action.abort)) &&
      !view.current.conversation.draftText &&
      !conversationRegistry.viewedSubagentAttachment &&
      doneRevision(view.current.conversation)
      ? view.current
      : null,
  );
  const actionClass = 'h-9 px-2 text-xs md:h-auto md:min-h-8 md:min-w-0 md:flex-auto md:px-2.5 md:py-1 md:text-[13px] md:leading-tight md:text-balance md:whitespace-normal';
  const archiveOption = $derived(done?.archives.find((choice) => choice.menuOnly));
  const archiveHint = $props.id();
  let archiveMenu = $state<ActionMenu>();
  const pending = $derived(
    rotation.snapshot.archives.flatMap((archive) => {
      const id = archive.conversationIds.find((id) => view.entries.has(id));
      const affected = id && view.entries.get(id);
      return affected ? [{ archive, affected }] : [];
    }),
  );

  async function startNewConversation(id: string) {
    rotation.error = null;
    const response = await newConversationInWorkspace(id);
    if (response && !response.success && !isConversationOpenCancelledResponse(response)) {
      rotation.error = response.error ?? 'Could not start a conversation.';
    }
  }

  function blockSpace(event: KeyboardEvent) {
    if (event.key === ' ') event.preventDefault();
  }

  function navigateCompletion(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key !== 'Tab' && event.key !== 'ArrowDown') return;
    const actions = Array.from(event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, a[href]'));
    const index = actions.findIndex((action) => action === event.target);
    if (index < 0) return;
    const next = event.key === 'Tab' ? actions[index + 1] : null;
    const target = next ?? document.getElementById('conversation-composer');
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    target.focus({ preventScroll: !next });
  }

  async function compactAndContinue(entry: Entry) {
    rotation.error = null;
    if (!isMobileViewport()) document.getElementById('conversation-composer')?.focus({ preventScroll: true });
    try {
      await compactConversation(entry.conversation);
    } catch (error) {
      rotation.error = error instanceof Error ? error.message : 'Could not compact conversation.';
    }
  }

  let now = $state(Date.now());
  $effect(() => {
    if (!pending.some(({ archive }) => !archive.held)) return;
    now = Date.now();
    const timer = setInterval(() => (now = Date.now()), 500);
    return () => clearInterval(timer);
  });
</script>

{#if done || pending.length}
  <div class="max-h-[33dvh] shrink-0 overflow-y-auto overscroll-contain text-sm max-md:px-2 max-md:py-1 md:pb-3">
    <div class="@container mx-auto grid grid-cols-1 gap-3 max-md:max-w-3xl md:max-w-[var(--transcript-width,852px)]">
      {#each pending as { archive, affected } (archive.id)}
        {@const target = archive.scope === 'task' ? (affected.row?.task?.name ?? affected.name) : affected.name}
        {@const seconds = Math.max(0, Math.ceil((archive.deadline - now) / 1000))}
        {@const wholeTask = archive.scope === 'task'}
        <section aria-label="Pending archive" class="border-warning/35 bg-warning/10 flex flex-wrap items-center gap-3 rounded-[14px] border p-3 md:px-4">
          <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-3">
            <Archive class="text-warning size-6 shrink-0" aria-hidden="true" />
            <div class="min-w-0 wrap-anywhere">
              <strong class="font-semibold">
                {archive.by} wants to {archive.abort ? 'abort and archive' : 'archive'}
                {wholeTask ? `the entire task “${target}”` : affected.id === view.current?.id ? 'this conversation' : `the conversation “${target}”`}
              </strong>
              <p class="text-foreground/80 mt-0.5 text-xs">
                <span class="tabular-nums">{archive.held ? 'Paused' : `Archiving in ${seconds}s`}</span> ·
                {wholeTask ? 'This closes all conversations and removes the worktrees. History is kept.' : 'This closes the conversation for everyone and keeps the history.'}
              </p>
            </div>
          </div>
          <div class="ml-auto flex flex-wrap gap-2 max-md:w-full">
            <Button
              variant="ghost"
              class="h-11 px-2 text-[13px] max-md:flex-auto md:h-8 md:px-2.5"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: archive.held ? 'resume' : 'hold' })}
            >
              {archive.held ? 'Resume' : 'Hold'}
            </Button>
            <Button
              variant="secondary"
              class="h-10 max-md:flex-auto md:order-last md:h-8 md:px-2.5 md:text-[13px]"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'cancel' })}
            >
              Keep open
            </Button>
            <Button
              variant="ghost"
              class="text-warning order-first h-10 max-md:flex-auto md:h-8 md:px-2.5 md:text-[13px]"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'now' })}
            >
              {archive.abort ? 'Abort and archive now' : 'Archive now'}
            </Button>
          </div>
        </section>
      {/each}
      {#if done}
        {@const hasTaskAction = done.archives.length > 1}
        <section aria-label="Conversation completion" onkeydowncapture={navigateCompletion} class="flex items-center gap-1.5 md:flex-wrap md:gap-x-2 md:gap-y-1 md:py-1">
          <p class="text-status-connected mr-auto flex items-center gap-1.5 font-semibold">
            <CircleCheck class="size-4" />
            <span class={hasTaskAction ? 'max-md:@max-[28rem]:sr-only' : '@max-[21rem]:sr-only'}>Marked done</span>
          </p>

          {#if done.agentChat}
            <Button id={completionActionId(done.id)} class="{actionClass} md:flex-initial" onkeydown={blockSpace} onclick={() => rotation.close(done.id)}>
              <X /> Close chat
            </Button>
          {:else}
            <div
              class="flex gap-1.5 md:gap-2 md:@max-[35rem]:grid md:@max-[35rem]:grid-cols-2 {hasTaskAction
                ? 'md:@max-[51rem]:order-last md:@max-[51rem]:w-full'
                : 'md:@max-[39rem]:order-last md:@max-[39rem]:w-full'}"
            >
              {#each done.archives as choice (JSON.stringify(choice.action))}
                {#if choice.action.scope === 'conversation'}
                  {@const swipe = archiveOption && isMobileViewport()}
                  <div
                    class="flex md:min-w-0 md:flex-auto {archiveOption && !swipe ? 'has-focus-visible:ring-ring/50 rounded-lg has-focus-visible:ring-3' : ''}"
                    class:col-span-full={hasTaskAction}
                  >
                    <Button
                      id={completionActionId(done.id)}
                      class="{actionClass} {swipe
                        ? 'relative touch-none pt-1.5 [-webkit-touch-callout:none]'
                        : archiveOption
                          ? 'rounded-r-none bg-clip-border focus-visible:border-transparent focus-visible:ring-0'
                          : ''}"
                      aria-label={choice.label}
                      aria-haspopup={swipe ? 'dialog' : undefined}
                      aria-describedby={swipe ? archiveHint : undefined}
                      onkeydown={blockSpace}
                      onclick={() => void rotation.act(choice.action)}
                      {@attach swipe ? rotationGesture('action', () => archiveMenu?.open()) : undefined}
                    >
                      {#if swipe}<ChevronUp class="absolute top-0.5 size-3" />{/if}
                      <Archive class={hasTaskAction ? 'max-md:hidden' : ''} />{isMobileViewport() ? 'Archive' : choice.label}
                    </Button>
                    {#if archiveOption}
                      {#if swipe}<span id={archiveHint} class="sr-only">Swipe up, hold or press Arrow Up for archive options</span>{/if}
                      <ActionMenu
                        bind:this={archiveMenu}
                        showMobileTrigger={false}
                        label="Archive options"
                        class="bg-primary text-primary-foreground hover:bg-primary/85 hover:text-primary-foreground data-[state=open]:bg-primary/85 border-primary-foreground/30 focus-visible:bg-primary-foreground focus-visible:text-primary w-8 rounded-l-none rounded-r-lg border-l focus-visible:ring-0"
                        items={[{ label: archiveOption.label, icon: Archive, run: () => void rotation.act(archiveOption.action) }]}
                      >
                        {#snippet trigger()}
                          <ChevronDown class="size-4" />
                        {/snippet}
                      </ActionMenu>
                    {/if}
                  </div>
                {:else if choice.menuOnly}
                  <Button variant="outline" class={actionClass} aria-label="Start new conversation" disabled={!connection.ready} onclick={() => void startNewConversation(done.id)}>
                    <Plus />{isMobileViewport() ? 'New' : 'Start new conversation'}
                  </Button>
                {:else}
                  <Button variant="outline" class={actionClass} aria-label={choice.label} onclick={() => void rotation.act(choice.action)}>
                    {#if isMobileViewport()}
                      {@const count = done.row?.task?.remaining}
                      Archive task{count && count > 1 ? ` (${count})` : ''}
                    {:else}
                      {choice.label}
                    {/if}
                  </Button>
                {/if}
              {/each}
              {#if hasConversationFeature(done.conversation, 'autoCompaction')}
                <Button
                  variant="outline"
                  class={actionClass}
                  aria-label="Compact and continue"
                  disabled={!connection.ready || done.conversation.isNavigatingTree}
                  onclick={() => void compactAndContinue(done)}
                >
                  {#if hasTaskAction}<FoldVertical class="hidden max-md:@max-[21rem]:block" />{/if}
                  <span class={hasTaskAction ? 'max-md:@max-[21rem]:hidden' : ''}>{isMobileViewport() ? 'Compact' : 'Compact and continue'}</span>
                </Button>
              {/if}
            </div>
            <ConversationChangesButton labeled />
          {/if}
        </section>
      {/if}
    </div>
  </div>
{/if}
