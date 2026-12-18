<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ChevronUp from '@lucide/svelte/icons/chevron-up';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import Plus from '@lucide/svelte/icons/plus';
  import ActionMenu from '#lib/home/ActionMenu.svelte';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import SessionChangesButton from '#lib/change-history/SessionChangesButton.svelte';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { newSessionInWorkspace, sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { compactSession, doneRevision, type Entry, type View } from './rotation-view.js';

  let { view }: { view: View } = $props();
  const done = $derived(view.current?.archives.length && !sessionRegistry.viewedSubagentAttachment && doneRevision(view.current.session) ? view.current : null);
  const archiveOption = $derived(done?.archives.find((choice) => choice.menuOnly));
  const archiveHint = $props.id();
  let archiveMenu = $state<ActionMenu>();
  const pending = $derived(
    rotation.snapshot.archives.flatMap((archive) => {
      const id = archive.sessionIds.find((id) => view.entries.has(id));
      const affected = id && view.entries.get(id);
      return affected ? [{ archive, affected }] : [];
    }),
  );

  async function startNewSession(id: string) {
    rotation.error = null;
    const response = await newSessionInWorkspace(id);
    if (response && !response.success && !isSessionOpenCancelledResponse(response)) {
      rotation.error = response.error ?? 'Could not start a session.';
    }
  }

  async function compactAndContinue(entry: Entry) {
    rotation.error = null;
    if (!isMobileViewport()) document.getElementById('session-composer')?.focus({ preventScroll: true });
    try {
      await compactSession(entry.session);
    } catch (error) {
      rotation.error = error instanceof Error ? error.message : 'Could not compact session.';
    }
  }

  function tabToComposer(event: KeyboardEvent) {
    if (event.key !== 'Tab' || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey || isMobileViewport()) return;
    const composer = document.getElementById('session-composer');
    if (!(composer instanceof HTMLTextAreaElement) || composer.disabled) return;
    event.preventDefault();
    composer.focus({ preventScroll: true });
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
  <div
    class="max-h-[33dvh] shrink-0 overflow-y-auto overscroll-contain text-sm max-md:px-3 md:pb-3"
    class:py-2={isMobileViewport() && (!done?.session.draftText || pending.length > 0)}
  >
    <div class="mx-auto grid grid-cols-1 gap-3 max-md:max-w-3xl md:max-w-[852px]">
      {#each pending as { archive, affected } (archive.id)}
        {@const target = archive.scope === 'task' ? (affected.row?.task?.name ?? affected.name) : affected.name}
        {@const seconds = Math.max(0, Math.ceil((archive.deadline - now) / 1000))}
        {@const wholeTask = archive.scope === 'task'}
        <section aria-label="Pending archive" class="border-warning/35 bg-warning/10 flex flex-wrap items-center gap-3 rounded-[14px] border p-3 md:px-4">
          <div class="flex min-w-0 flex-[1_1_18rem] items-center gap-3">
            <Archive class="text-warning size-6 shrink-0" aria-hidden="true" />
            <div class="min-w-0 wrap-anywhere">
              <strong class="font-semibold">
                {archive.by} wants to archive {wholeTask ? `the entire task “${target}”` : affected.id === view.current?.id ? 'this session' : `the session “${target}”`}
              </strong>
              <p class="text-foreground/80 mt-0.5 text-xs">
                <span class="tabular-nums">{archive.held ? 'Paused' : `Archiving in ${seconds}s`}</span> ·
                {wholeTask ? 'This closes all sessions and removes the worktrees. History is kept.' : 'This closes the session for everyone and keeps the history.'}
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
              Archive now
            </Button>
          </div>
        </section>
      {/each}
      {#if done}
        <section aria-label="Session completion" class="flex flex-wrap items-center justify-end gap-x-3 gap-y-1 md:gap-x-5 md:gap-y-2 md:py-0.5">
          {#if !done.session.draftText}
            <p class="text-status-connected mr-auto flex items-center gap-1.5 text-[15px] font-semibold">
              <CircleCheck class="size-4" /> Marked done
            </p>

            <div class="flex w-full flex-wrap gap-1.5 md:order-last md:w-auto md:gap-2">
              {#each done.archives as choice (JSON.stringify(choice.action))}
                {#if choice.action.scope === 'session'}
                  {@const swipe = archiveOption && isMobileViewport()}
                  <div class="flex max-md:flex-auto">
                    <Button
                      id={`archive-session-${done.id}`}
                      class="h-10 text-[13px] max-md:flex-auto max-md:px-2 md:h-[30px] {archiveOption ? 'touch-none rounded-r-none [-webkit-touch-callout:none]' : ''}"
                      aria-describedby={swipe ? archiveHint : undefined}
                      onclick={() => void rotation.act(choice.action)}
                      {@attach swipe ? rotationGesture('action', () => archiveMenu?.open()) : undefined}
                    >
                      <Archive />{choice.label}
                    </Button>
                    {#if archiveOption}
                      {#if swipe}<span id={archiveHint} class="sr-only">Swipe up or press Arrow Up for archive options</span>{/if}
                      <ActionMenu
                        bind:this={archiveMenu}
                        label="Archive options"
                        class="bg-primary text-primary-foreground hover:bg-primary/85 hover:text-primary-foreground data-[state=open]:bg-primary/85 border-primary-foreground/30 size-10 rounded-l-none rounded-r-lg border-l md:size-[30px]"
                        items={[{ label: archiveOption.label, icon: Archive, run: () => void rotation.act(archiveOption.action) }]}
                      >
                        {#snippet trigger()}
                          {#if swipe}<ChevronUp class="size-4" />{:else}<ChevronDown class="size-4" />{/if}
                        {/snippet}
                      </ActionMenu>
                    {/if}
                  </div>
                {:else if choice.menuOnly}
                  <Button
                    variant="outline"
                    class="h-10 text-[13px] max-md:flex-auto max-md:px-2 md:h-[30px]"
                    disabled={!connection.ready}
                    onclick={() => void startNewSession(done.id)}
                  >
                    <Plus />Start new session
                  </Button>
                {:else}
                  <Button variant="outline" class="h-10 text-[13px] max-md:flex-auto max-md:px-2 md:h-[30px]" onclick={() => void rotation.act(choice.action)}>
                    {choice.label}
                  </Button>
                {/if}
              {/each}
              <Button
                variant="outline"
                class="h-10 text-[13px] max-md:flex-auto max-md:px-2 md:h-[30px]"
                disabled={!connection.ready || done.session.isNavigatingTree}
                onclick={() => void compactAndContinue(done)}
              >
                Compact and continue
              </Button>
              <SessionChangesButton labeled />
            </div>
          {/if}
          <label
            class="text-muted-foreground hover:text-foreground has-checked:text-primary relative flex w-fit cursor-pointer items-center gap-2 text-[13px] max-md:mr-auto max-md:min-h-10"
          >
            <input
              type="checkbox"
              class="peer accent-primary border-muted-foreground/60 bg-secondary checked:border-primary checked:bg-primary focus-visible:outline-ring size-[17px] shrink-0 appearance-none rounded-[5px] border focus-visible:outline-2 focus-visible:outline-offset-2 forced-colors:appearance-auto"
              checked={done.session.archiveAfterReplyRevision === done.row?.revision}
              onchange={(event) => {
                done.session.archiveAfterReplyRevision = event.currentTarget.checked ? done.row?.revision : undefined;
              }}
              onkeydown={tabToComposer}
            />
            <Check class="text-primary-foreground pointer-events-none absolute left-px hidden size-[15px] peer-checked:block forced-colors:peer-checked:hidden" />
            Archive this session after next reply
          </label>
        </section>
      {/if}
    </div>
  </div>
{/if}
