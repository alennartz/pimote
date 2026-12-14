<script lang="ts">
  import Archive from '@lucide/svelte/icons/archive';
  import CircleCheck from '@lucide/svelte/icons/circle-check';
  import { Button } from '#lib/components/ui/button/index.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import type { View } from './rotation-view.js';

  let { view }: { view: View } = $props();
  const done = $derived(
    view.current?.row?.phase === 'done' &&
      view.current.row.revision !== view.current.session.submittedDoneRevision &&
      !sessionRegistry.viewedSubagentAttachment &&
      view.current.archives.length
      ? view.current
      : null,
  );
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
  <div class="border-border max-h-[33dvh] shrink-0 overflow-y-auto overscroll-contain border-t px-4 text-sm" class:py-3={!done?.session.draftText || pending.length > 0}>
    <div class="mx-auto grid max-w-3xl gap-3">
      {#each pending as { archive, affected } (archive.id)}
        <section aria-label="Pending archive">
          <div class="text-status-reconnecting">
            <strong>{archive.by} · {archive.scope === 'task' ? 'Archiving entire task' : 'Archiving session'}</strong>
            · <span class="tabular-nums">{archive.held ? 'Held' : `${Math.max(0, Math.ceil((archive.deadline - now) / 1000))}s`}</span>
          </div>
          <div class="text-muted-foreground truncate text-xs">{archive.scope === 'task' ? (affected.row?.task?.name ?? affected.name) : affected.name}</div>
          <div class="mt-2 flex flex-wrap gap-1.5">
            <Button variant="outline" class="h-10 max-md:flex-auto" onclick={() => void rotation.act({ op: 'control', id: archive.id, action: archive.held ? 'resume' : 'hold' })}>
              {archive.held ? 'Resume' : 'Hold'}
            </Button>
            <Button variant="outline" class="h-10 max-md:flex-auto" onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'cancel' })}>Cancel</Button>
            <Button variant="outline" class="h-10 max-md:flex-auto" onclick={() => void rotation.act({ op: 'control', id: archive.id, action: 'now' })}>Archive now</Button>
          </div>
        </section>
      {/each}
      {#if done}
        {@const task = done.row?.task}
        <section aria-label="Session completion">
          {#if !done.session.draftText}
            <p class="text-status-connected mb-1 flex items-center gap-1.5 text-[13px]"><CircleCheck class="size-4" /> Marked done</p>
            <h2 class="truncate font-semibold">
              {#if task}
                {task.name} · {task.allDone ? `${task.remaining} of ${task.remaining} sessions done` : 'Other sessions still open'}
              {:else}
                Ready to archive
              {/if}
            </h2>
            {#if task?.allDone}<p class="text-muted-foreground mt-1 text-xs">Archiving the task removes its worktrees and keeps conversation history.</p>{/if}
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              {#each done.archives as choice (JSON.stringify(choice.action))}
                {@const primary = choice.action.scope === 'session'}
                <Button
                  id={primary ? `archive-session-${done.id}` : undefined}
                  variant={primary ? 'default' : 'outline'}
                  class="h-10 max-md:flex-auto"
                  onclick={() => void rotation.act(choice.action)}
                >
                  {#if primary}<Archive />{/if}{choice.label}
                </Button>
              {/each}
            </div>
          {/if}
          <label
            class="text-muted-foreground hover:text-foreground has-checked:text-primary flex min-h-9 w-fit cursor-pointer items-center gap-2 text-[13px] font-medium"
            class:mt-1={!done.session.draftText}
          >
            <input
              type="checkbox"
              class="accent-primary size-4 shrink-0"
              checked={done.session.archiveAfterReplyRevision === done.row?.revision}
              onchange={(event) => {
                done.session.archiveAfterReplyRevision = event.currentTarget.checked ? done.row?.revision : undefined;
              }}
              onkeydown={tabToComposer}
            />
            Archive after the next reply
          </label>
        </section>
      {/if}
    </div>
  </div>
{/if}
