<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { Dialog } from 'bits-ui';
  import { getAbortSignal, tick, untrack } from 'svelte';
  import type { TaskRequest, TaskWorkspace } from '@pimote/shared';
  import ArrowLeft from '@lucide/svelte/icons/arrow-left';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import X from '@lucide/svelte/icons/x';
  import WorkspaceNatureIcon, { workspaceIconKind } from '#lib/components/WorkspaceNatureIcon.svelte';
  import { isSessionOpenCancelledResponse } from '#lib/session-open-response.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { openNewSession } from '#lib/stores/session-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import type { SessionHarness } from '#lib/session-harness.js';
  import HarnessPicker from '#lib/components/HarnessPicker.svelte';
  import CreateTask from './CreateTask.svelte';
  import { fitKeyboard } from './TaskPicker.svelte';
  import { readTaskIndex } from './task-index.js';

  let {
    primary,
    harness = $bindable(),
    stack,
    onClose,
    onBack,
  }: {
    primary: string;
    harness?: SessionHarness;
    stack?: string;
    onClose: () => void;
    onBack?: () => void;
  } = $props();

  const owner = $derived(workspaceStore.workspaces.find((item) => item.path === primary));
  let hub = $state(untrack(() => !!owner && workspaceIconKind(owner) === 'hub'));
  const snapshot = $derived(rotation.snapshot.tasks.filter((item) => item.primary === primary));
  const needsList = untrack(() => (owner?.taskCount ?? 0) > snapshot.length || (!!stack && !snapshot.some((item) => item.id === stack)));
  let listed = $state.raw<TaskWorkspace[]>();
  let retry = $state(0);
  let error = $state('');
  let busy = $state(false);
  let created = $state.raw<TaskWorkspace>();
  const startingSession = $derived(busy && !!created);
  let sheet: HTMLDivElement | null = $state(null);

  function focusName() {
    if (isMobileViewport()) return;
    sheet?.querySelector('input')?.focus({ preventScroll: true });
  }

  $effect(() => {
    if (!needsList) return;
    const signal = getAbortSignal();
    void retry;
    error = '';
    void readTaskIndex({ op: 'index', primary, tab: 'active' }, signal)
      .then(({ rows }) => {
        if (signal.aborted) return;
        listed = rows;
        void tick().then(focusName);
      })
      .catch((reason: unknown) => {
        if (!signal.aborted) error = reason instanceof Error ? reason.message : 'Could not load tasks.';
      });
  });

  async function start(request?: Extract<TaskRequest, { op: 'create' }>) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      if (!created && request) created = (await taskWorkspace(request)).task;
      if (!created) throw new Error('The new task was not returned.');
      const response = await openNewSession(created.path, harness);
      if (isSessionOpenCancelledResponse(response)) throw new Error('Session start cancelled.');
      if (!response.success) throw new Error(response.error || 'Could not start a session.');
      onClose();
    } catch (reason) {
      error = reason instanceof Error ? reason.message : created ? 'Could not start a session.' : 'Could not create the task.';
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root
  open={!startingSession}
  onOpenChange={(open) => {
    if (!open) onClose();
  }}
>
  <Dialog.Portal>
    <Dialog.Overlay class="fixed inset-0 z-[59] bg-black/30 backdrop-blur-[4px]" />
    <Dialog.Content
      bind:ref={sheet}
      onCloseAutoFocus={(event) => {
        if (startingSession) event.preventDefault();
      }}
      onOpenAutoFocus={(event) => {
        if (isMobileViewport()) {
          event.preventDefault();
          sheet?.focus({ preventScroll: true });
        } else if (!needsList) {
          event.preventDefault();
          focusName();
        }
      }}
      onEscapeKeydown={(event) => {
        if (busy) event.preventDefault();
        else if (onBack && !created) {
          event.preventDefault();
          onBack();
        }
      }}
      onInteractOutside={(event) => {
        if (busy) event.preventDefault();
      }}
    >
      {#snippet child({ props })}
        <div {...props} class="sheet" use:fitKeyboard>
          <header>
            {#if onBack && !created}
              <button type="button" class="back" aria-label="Back" disabled={busy} onclick={onBack}><ArrowLeft /></button>
            {/if}
            <Dialog.Title class="shrink-0 text-[17px] font-[640] tracking-[-0.025em]">{stack ? 'Stack task' : 'New task'}</Dialog.Title>
            <span class="owner" title={primary}>
              <WorkspaceNatureIcon kind={hub ? 'hub' : 'repository'} class="size-[15px] shrink-0" />
              <span class="truncate">{owner?.name ?? primary.split('/').at(-1)}</span>
            </span>
            <button type="button" class="ml-auto" aria-label="Close" disabled={busy} onclick={onClose}><X /></button>
          </header>
          <fieldset disabled={busy} aria-busy={busy}>
            <HarnessPicker bind:harness />
            {#if created}
              <p>Created <strong>{created.name}</strong>.</p>
            {:else if needsList && !listed}
              {#if !error}<p role="status">Loading tasks…</p>{/if}
            {:else}
              <CreateTask {primary} {stack} tasks={listed ?? snapshot} bind:hub create={start} />
            {/if}
            {#if busy}<p role="status">Creating task…</p>{/if}
            {#if error}
              <p role="alert">{error}</p>
              {#if created}
                <button type="button" onclick={() => start()}>Retry session <ArrowRight /></button>
              {:else if needsList && !listed}
                <button type="button" onclick={() => retry++}>Retry</button>
              {/if}
            {/if}
          </fieldset>
        </div>
      {/snippet}
    </Dialog.Content>
  </Dialog.Portal>
</Dialog.Root>

<style>
  .sheet {
    --offset: clamp(16px, 12dvh, 120px);
    position: fixed;
    inset: var(--offset) 0 auto;
    margin-inline: auto;
    z-index: 60;
    display: flex;
    flex-direction: column;
    width: min(570px, calc(100% - 32px));
    max-height: calc(100dvh - var(--offset) - 16px);
    overflow: hidden;
    background: var(--background);
    color: var(--foreground);
    font-size: 14px;
    line-height: 1.45;
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 18px 70px var(--shadow-color);
    outline: none;
  }
  header {
    display: flex;
    align-items: center;
    flex: none;
    min-height: 48px;
    padding: 0 8px 0 20px;
    gap: 6px;
    border-bottom: 1px solid var(--border);
  }
  .owner {
    display: flex;
    min-width: 0;
    align-items: center;
    gap: 6px;
    color: var(--muted-foreground);
    font-size: 13px;
  }
  .owner::before {
    content: '/';
    opacity: 0.6;
    margin: 0 4px;
  }
  button {
    display: flex;
    justify-content: center;
    align-items: center;
    flex: none;
    min-height: 32px;
    width: 32px;
    cursor: pointer;
    border-radius: 5px;
    color: var(--muted-foreground);
  }
  button:hover {
    background: color-mix(in srgb, var(--foreground) 8%, transparent);
  }
  button :global(svg) {
    width: 16px;
    height: 16px;
  }
  .back {
    margin-left: -13px;
  }
  fieldset {
    min-width: 0;
    min-height: 0;
    padding: 18px 20px;
    scroll-padding: 10px;
    overflow-y: auto;
    overscroll-behavior: contain;
    overflow-wrap: anywhere;
  }
  fieldset button {
    width: auto;
    margin: 16px 0 0 auto;
    padding: 0 12px;
    gap: 6px;
    background: var(--primary);
    color: var(--primary-foreground);
    font-size: 13px;
    font-weight: 500;
  }
  p[role] {
    font-size: 13px;
    color: var(--muted-foreground);
    margin-top: 8px;
  }
  p[role='alert'] {
    color: var(--destructive);
  }
  @media (width < 768px) {
    .sheet {
      inset: var(--visible-top, 0px) 0 auto;
      width: 100%;
      height: var(--visible-height, 100dvh);
      max-height: 100%;
      border: none;
      border-radius: 0;
    }
    header {
      min-height: 50px;
      padding: 0 4px 0 16px;
      gap: 3px;
    }
    button {
      width: 44px;
      min-height: 44px;
    }
    fieldset {
      padding: 16px 16px max(24px, env(safe-area-inset-bottom));
    }
  }
</style>
