<script lang="ts">
  import Ellipsis from '@lucide/svelte/icons/ellipsis';
  import Plus from '@lucide/svelte/icons/plus';
  import X from '@lucide/svelte/icons/x';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Popover from '#lib/components/ui/popover/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { openRotationLauncher } from '#lib/launcher/rotation-launcher.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import InviteToChatDialog from './InviteToChatDialog.svelte';
  import QueueCallButton from './QueueCallButton.svelte';
  import RotationActions from './RotationActions.svelte';
  import ScheduleFollowUp from './ScheduleFollowUp.svelte';
  import RotationGroups from './RotationGroups.svelte';
  import RotationParking from './RotationParking.svelte';
  import { queuePhases, toggleParking, type Entry, type Panel, type View } from './rotation-view.js';

  let { view, panel = $bindable(), onBar = false, queueBottomInset = 8 }: { view: View; panel: Panel | null; onBar?: boolean; queueBottomInset?: number } = $props();
  let invitation = $state<{ conversationId: string; users: string[] } | null>(null);
  let followUp = $state.raw<Entry | null>(null);
  let deleting = $state.raw<Entry | null>(null);
  let deleteError = $state('');
  let busy = $state(false);
  const target = $derived(panel && 'id' in panel ? view.entries.get(panel.id) : undefined);
  const queue = $derived(panel?.kind === 'queue' || panel?.kind === 'parked');
  const title = $derived(panel?.kind === 'actions' ? target?.name : panel?.kind === 'park' ? 'Park conversation' : panel?.kind === 'parked' ? 'Parked' : 'Work queue');

  $effect(() => {
    if (panel && 'id' in panel && (!target || (panel.kind === 'park' && target.row?.park))) dismiss();
  });

  function dismiss() {
    panel = null;
  }

  function menu(entry: Entry) {
    panel = { kind: 'actions', id: entry.id };
  }

  function navigateActions(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === 'ArrowLeft') {
      event.preventDefault();
      dismiss();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')];
    const index = buttons.findIndex((button) => button === event.target);
    const next = event.key === 'ArrowDown' ? (buttons[index + 1] ?? buttons[0]) : (buttons[index - 1] ?? buttons.at(-1));
    event.preventDefault();
    next?.focus();
  }

  async function deleteConversation(entry: Entry) {
    busy = true;
    try {
      const result = await connection.send({ type: 'delete_conversation', conversationId: entry.id, workspacePath: entry.conversation.workspacePath });
      if (!result.success) throw new Error(result.error || 'Could not delete conversation.');
      deleting = null;
    } catch (error) {
      deleteError = error instanceof Error ? error.message : 'Could not delete conversation.';
    } finally {
      busy = false;
    }
  }

  /** The bar and composer stay outside the sheet, even as the keyboard moves them. */
  function anchor(sheet: HTMLElement) {
    const trigger = document.activeElement;
    const bar = onBar ? document.querySelector<HTMLElement>('[data-rotation-bar]') : null;
    const measure = () => {
      sheet.style.height = `${Math.max(0, bar?.getBoundingClientRect().top ?? innerHeight)}px`;
    };
    const observer = new ResizeObserver(measure);
    for (const el of [bar, bar?.closest('main'), document.querySelector('#conversation-composer')]) if (el) observer.observe(el);
    measure();
    window.addEventListener('resize', measure);
    window.addEventListener('scroll', measure, true);
    function outside(event: PointerEvent) {
      if (!(event.target instanceof Node) || sheet.contains(event.target) || (onBar && bar?.contains(event.target))) return;
      dismiss();
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      event.preventDefault();
      dismiss();
      if (trigger instanceof HTMLElement) trigger.focus({ preventScroll: true });
    }
    window.addEventListener('pointerdown', outside);
    window.addEventListener('keydown', escape);
    sheet.querySelector<HTMLElement>('[role=dialog]')?.focus({ preventScroll: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
      window.removeEventListener('scroll', measure, true);
      window.removeEventListener('pointerdown', outside);
      window.removeEventListener('keydown', escape);
    };
  }
</script>

{#snippet contents()}
  {#if panel?.kind === 'queue'}
    <div class="border-border flex items-center border-b pb-1.5">
      <Button
        class="h-11 flex-1 justify-start"
        variant="ghost"
        onclick={() => {
          dismiss();
          openRotationLauncher();
        }}
      >
        <Plus /> New…
      </Button>
      <Button
        variant="ghost"
        class="h-11"
        onclick={() => {
          dismiss();
          rotation.openWork();
        }}
      >
        Backlog
      </Button>
      <QueueCallButton variant="inline" {dismiss} />
      {#if view.current}
        {@const current = view.current}
        <Button class="text-muted-foreground size-11" variant="ghost" aria-label="Current conversation actions" onclick={() => menu(current)}><Ellipsis /></Button>
      {/if}
    </div>
    <RotationGroups {view} groups={[...queuePhases, 'active']} {menu} {dismiss} />
  {:else if panel?.kind === 'parked'}
    <RotationGroups {view} groups={[panel.kind]} {menu} {dismiss} />
  {:else if target}
    {@const entry = target}
    {#key entry.id}
      {#if panel?.kind === 'actions'}
        <RotationActions
          {entry}
          {dismiss}
          invite={(users) => {
            invitation = { conversationId: entry.id, users };
            dismiss();
          }}
          followUp={() => {
            followUp = entry;
            dismiss();
          }}
          confirmDelete={() => {
            deleteError = '';
            deleting = entry;
            dismiss();
          }}
          parking={() => (panel = entry.row ? toggleParking(entry.row, panel?.kind === 'actions' ? panel.anchor : undefined) : null)}
        />
      {:else}
        <RotationParking {entry} {dismiss} />
      {/if}
    {/key}
  {/if}
{/snippet}

{#if panel}
  {#if isMobileViewport()}
    <div class="fixed inset-x-0 top-0 z-40 flex items-end overflow-hidden bg-black/45" {@attach anchor}>
      <button class="absolute inset-0" tabindex="-1" aria-label="Close sheet" onclick={dismiss}></button>
      <div
        class="bg-popover text-popover-foreground border-border motion-safe:animate-in motion-safe:slide-in-from-bottom relative max-h-[96%] w-full overflow-y-auto overscroll-contain rounded-t-2xl border border-b-0 p-3 pt-1.5 text-sm shadow-xl outline-none motion-safe:duration-200"
        class:flex={queue || panel.kind === 'park'}
        class:flex-col={queue || panel.kind === 'park'}
        role="dialog"
        data-rotation-menu
        aria-label={title}
        tabindex="-1"
      >
        <div class="flex shrink-0 items-center gap-2 pl-2">
          <h2 class="min-w-0 flex-1 truncate text-base font-semibold">{title}</h2>
          <Button variant="ghost" class="text-muted-foreground size-11" aria-label="Dismiss" onclick={dismiss}><X /></Button>
        </div>
        {#if queue}
          {#key panel.kind}
            <div class="flex overflow-y-auto overscroll-contain" class:flex-col-reverse={!view.highestAtTop} class:flex-col={view.highestAtTop}>
              <div class="min-w-0 shrink-0">{@render contents()}</div>
            </div>
          {/key}
        {:else}
          {@render contents()}
        {/if}
      </div>
    </div>
  {:else if 'anchor' in panel && panel.anchor}
    {@const parking = panel.kind === 'park'}
    {@const besideRow = panel.anchor instanceof HTMLElement && panel.anchor.hasAttribute('data-rotation-row')}
    <Popover.Root
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <Popover.Content
        data-rotation-menu
        role="dialog"
        aria-label={title}
        onkeydown={parking ? undefined : navigateActions}
        customAnchor={panel.anchor}
        side={besideRow ? 'right' : 'bottom'}
        align={besideRow || parking ? 'center' : 'start'}
        sideOffset={besideRow ? 16 : parking ? 8 : 4}
        collisionPadding={besideRow ? { top: 8, left: 8, right: 8, bottom: Math.max(8, queueBottomInset) } : 8}
        class={parking
          ? 'grid max-h-(--bits-popover-content-available-height) w-[440px] grid-cols-[minmax(0,1fr)] gap-2 overflow-y-auto overscroll-contain rounded-xl text-sm shadow-xl'
          : 'max-h-(--bits-popover-content-available-height) w-64 overflow-y-auto overscroll-contain p-1 text-sm'}
      >
        {#if parking}
          <div class="flex items-center justify-between">
            <h2 class="text-base font-medium">{title}</h2>
            <Button variant="ghost" class="-my-1.5 -mr-2" size="icon-sm" aria-label="Close" onclick={dismiss}><X /></Button>
          </div>
        {:else}
          <h2 class="text-muted-foreground truncate px-3 py-2 font-medium">{title}</h2>
        {/if}
        {@render contents()}
      </Popover.Content>
    </Popover.Root>
  {:else}
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) dismiss();
      }}
    >
      <Dialog.Content data-rotation-menu class="bg-popover gap-2 sm:max-w-[440px]">
        <Dialog.Header><Dialog.Title class="truncate pr-8">{title}</Dialog.Title></Dialog.Header>
        {#if panel.kind === 'park'}
          {@render contents()}
        {:else}
          <div>{@render contents()}</div>
        {/if}
      </Dialog.Content>
    </Dialog.Root>
  {/if}
{/if}

{#if followUp}
  <ScheduleFollowUp entry={followUp} dismiss={() => (followUp = null)} />
{/if}
{#if invitation}
  <InviteToChatDialog {...invitation} onClose={() => (invitation = null)} />
{/if}
{#if deleting}
  {@const entry = deleting}
  <Dialog.Root
    open
    onOpenChange={(open) => {
      if (!open && !busy) deleting = null;
    }}
  >
    <Dialog.Content showCloseButton={false}>
      <Dialog.Header>
        <Dialog.Title>Delete conversation</Dialog.Title>
        <Dialog.Description>This will permanently delete “{entry.name}”. This cannot be undone.</Dialog.Description>
      </Dialog.Header>
      {#if deleteError}<p class="text-destructive" role="alert">{deleteError}</p>{/if}
      <Dialog.Footer>
        <Button variant="outline" disabled={busy} onclick={() => (deleting = null)}>Cancel</Button>
        <Button variant="destructive" disabled={busy} onclick={() => void deleteConversation(entry)}>Delete</Button>
      </Dialog.Footer>
    </Dialog.Content>
  </Dialog.Root>
{/if}
