<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import Check from '@lucide/svelte/icons/check';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import type { View } from './rotation-view.js';

  let { view }: { view: View } = $props();
  const mobile = $derived(isMobileViewport());
  const done = $derived(view.current?.row?.phase === 'done' && !sessionRegistry.viewedSubagentAttachment && view.current.archives.length ? view.current : null);
  const pending = $derived(
    rotation.snapshot.archives.flatMap((archive) => {
      const id = archive.sessionIds.find((id) => view.entries.has(id));
      const affected = id && view.entries.get(id);
      return affected ? [{ archive, affected }] : [];
    }),
  );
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
    class="border-border max-h-[33dvh] shrink-0 overflow-y-auto overscroll-contain text-sm max-md:border-t max-md:px-4 md:pb-3"
    class:py-3={mobile && (!done?.session.draftText || pending.length > 0)}
  >
    <div class="mx-auto grid grid-cols-1 gap-3 max-md:max-w-3xl md:max-w-[852px]">
      {#each pending as { archive, affected } (archive.id)}
        {@const target = archive.scope === 'task' ? (affected.row?.task?.name ?? affected.name) : affected.name}
        {@const seconds = Math.max(0, Math.ceil((archive.deadline - now) / 1000))}
        {@const wholeTask = archive.scope === 'task'}
        <section
          aria-label="Pending archive"
          class="md:border-warning/35 md:bg-warning/10 md:flex md:flex-wrap md:items-center md:gap-3 md:rounded-[14px] md:border md:px-4 md:py-3"
        >
          {#if mobile}
            <div class="text-status-reconnecting">
              <strong>{archive.by} · {wholeTask ? 'Archiving entire task' : 'Archiving session'}</strong>
              · <span class="tabular-nums">{archive.held ? 'Held' : `${seconds}s`}</span>
            </div>
            <div class="text-muted-foreground truncate text-xs">{target}</div>
          {:else}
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
          {/if}
          <div class="flex flex-wrap gap-1.5 max-md:mt-2 md:ml-auto md:gap-2">
            <Button
              variant={mobile ? 'outline' : 'ghost'}
              class="h-10 max-md:flex-auto md:h-8 md:px-2.5 md:text-[13px]"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: archive.held ? 'resume' : 'hold' })}
            >
              {archive.held ? 'Resume' : 'Hold'}
            </Button>
            <Button
              variant={mobile ? 'outline' : 'secondary'}
              class="h-10 max-md:flex-auto md:order-last md:h-8 md:px-2.5 md:text-[13px]"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'cancel' })}
            >
              {mobile ? 'Cancel' : 'Keep open'}
            </Button>
            <Button
              variant={mobile ? 'outline' : 'ghost'}
              class="md:text-warning h-10 max-md:flex-auto md:order-first md:h-8 md:px-2.5 md:text-[13px]"
              onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'now' })}
            >
              Archive now
            </Button>
          </div>
        </section>
      {/each}
      {#if done}
        {@const task = done.row?.task}
        <section aria-label="Session completion" class="md:flex md:flex-wrap md:items-center md:justify-end md:gap-x-5 md:gap-y-2 md:py-0.5">
          {#if !done.session.draftText}
            <p class="text-status-connected flex items-center gap-1.5 text-[13px] max-md:mb-1 md:mr-auto md:text-[15px] md:font-semibold">
              <CircleCheck class="size-4" /> Marked done
            </p>
            {#if mobile}
              <h2 class="truncate font-semibold">
                {#if task}
                  {task.name} · {task.allDone ? `${task.remaining} of ${task.remaining} sessions done` : 'Other sessions still open'}
                {:else}
                  Ready to archive
                {/if}
              </h2>
              {#if task?.allDone}<p class="text-muted-foreground mt-1 text-xs">Archiving the task removes its worktrees and keeps conversation history.</p>{/if}
            {/if}
            <div class="flex flex-wrap gap-1.5 max-md:mt-2.5 md:order-last md:gap-2">
              {#each done.archives as choice (JSON.stringify(choice.action))}
                {@const primary = choice.action.scope === 'session'}
                <Button
                  id={primary ? `archive-session-${done.id}` : undefined}
                  variant={primary ? 'default' : 'outline'}
                  class="h-10 max-md:flex-auto md:h-[30px] md:text-[13px]"
                  onclick={() => void rotation.act(choice.action)}
                >
                  {#if primary}<Archive />{/if}{choice.label}
                </Button>
              {/each}
            </div>
          {/if}
          <label
            class="text-muted-foreground hover:text-foreground has-checked:text-primary relative flex w-fit cursor-pointer items-center gap-2 text-[13px] max-md:min-h-9 max-md:font-medium"
            class:mt-1={mobile && !done.session.draftText}
          >
            <input
              type="checkbox"
              class="peer accent-primary md:border-muted-foreground/60 md:bg-secondary md:checked:border-primary md:checked:bg-primary md:focus-visible:outline-ring size-4 shrink-0 md:size-[17px] md:appearance-none md:rounded-[5px] md:border md:focus-visible:outline-2 md:focus-visible:outline-offset-2 md:forced-colors:appearance-auto"
              checked={done.session.archiveAfterReplyRevision === done.row?.revision}
              onchange={(event) => {
                done.session.archiveAfterReplyRevision = event.currentTarget.checked ? done.row?.revision : undefined;
              }}
              onkeydown={tabToComposer}
            />
            <Check class="text-primary-foreground pointer-events-none absolute left-px hidden size-[15px] md:peer-checked:block md:forced-colors:peer-checked:hidden" />
            {mobile ? 'Archive after the next reply' : 'Archive this session after next reply'}
          </label>
        </section>
      {/if}
    </div>
  </div>
{/if}
