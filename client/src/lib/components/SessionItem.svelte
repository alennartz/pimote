<script lang="ts">
  import { ContextMenu } from 'bits-ui';
  import { resolve } from '$app/paths';
  import type { ChangeHistorySummary, ListChangeHistoriesResponseData, SessionInfo } from '@pimote/shared';
  import { reviewHref } from '#lib/change-history/route.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { sessionRegistry, switchToSession, closeSession, openExistingSession } from '#lib/stores/session-registry.svelte.js';
  import { listSessionInvitees } from './session-invitees.js';
  import InviteToChatDialog from './InviteToChatDialog.svelte';
  import UserPlus from '@lucide/svelte/icons/user-plus';
  import Archive from '@lucide/svelte/icons/archive';
  import GitBranch from '@lucide/svelte/icons/git-branch';
  import Pencil from '@lucide/svelte/icons/pencil';
  import Trash2 from '@lucide/svelte/icons/trash-2';
  import Undo2 from '@lucide/svelte/icons/undo-2';
  import X from '@lucide/svelte/icons/x';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { formatRelativeTime } from '#lib/format-relative-time.js';
  import SwipeableCard from './SwipeableCard.svelte';
  import type { SwipeActionOutcome } from './swipe-action.js';
  import SessionRenameDialog from './SessionRenameDialog.svelte';

  interface Props {
    session: SessionInfo;
    workspacePath: string;
    onSessionSelect?: () => void;
  }

  let { session, workspacePath, onSessionSelect }: Props = $props();

  const isActive = $derived(sessionRegistry.isActiveSession(session.id));
  /** Shorten a cwd path to at most the last 2 segments, with … prefix when truncated. */
  function shortenCwd(cwd: string): string {
    const segments = cwd.split('/').filter(Boolean);
    if (segments.length <= 2) return cwd;
    return '…/' + segments.slice(-2).join('/');
  }

  const cwdLabel = $derived(session.cwd && session.cwd !== workspacePath ? shortenCwd(session.cwd) : null);

  let invitees = $state<string[] | null>(null);
  let showDeleteDialog = $state(false);
  let showHistoryDialog = $state(false);
  let historyLoading = $state(false);
  let historyError = $state<string | null>(null);
  let histories = $state<ReadonlyArray<ChangeHistorySummary>>([]);
  const historyRequest = { version: 0 };

  async function listSessionHistories(): Promise<void> {
    const version = ++historyRequest.version;
    const rootId = session.id;
    showHistoryDialog = true;
    historyLoading = true;
    historyError = null;
    histories = [];
    try {
      const response = await connection.send({ type: 'list_change_histories', sessionId: rootId });
      if (!response.success) throw new Error(response.error ?? 'Session changes are unavailable.');
      const data = response.data as ListChangeHistoriesResponseData | undefined;
      if (!data || !Array.isArray(data.histories)) throw new Error('Session changes are unavailable.');
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog) histories = data.histories;
    } catch (error) {
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog)
        historyError = error instanceof Error ? error.message : 'Session changes are unavailable.';
    } finally {
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog) historyLoading = false;
    }
  }

  function displayName(): string {
    if (session.name) return session.name;
    if (session.firstMessage) {
      return session.firstMessage.length > 60 ? session.firstMessage.slice(0, 60) + '…' : session.firstMessage;
    }
    return `Session ${session.id.slice(0, 8)}`;
  }

  async function openSession() {
    try {
      onSessionSelect?.();
      if (isActive) {
        switchToSession(session.id);
        return;
      }
      // The server rejects a soft open of an archived session (DR-068). A
      // click is an explicit user action: unarchive first, then open.
      if (session.archived && !(await setArchived(false))) return;
      await openExistingSession(session.id, workspacePath, { switchTo: true });
    } catch (e) {
      console.error('Failed to open session:', e);
    }
  }

  /** Send archive_session. Returns whether the server accepted it. Archiving
   *  a session open on this client also closes it. */
  async function setArchived(archived: boolean): Promise<boolean> {
    try {
      const response = await connection.send({
        type: 'archive_session',
        workspacePath,
        sessionIds: [session.id],
        archived,
      });
      if (!response.success) {
        console.error('Failed to update archive state:', response.error);
        return false;
      }
      if (archived && isActive) {
        closeSession(session.id);
      }
      return true;
    } catch (e) {
      console.error('Failed to update archive state:', e);
      return false;
    }
  }

  // --- Swipe actions (mobile) ------------------------------------------------
  //
  // A workspace row outlives both actions: closing keeps the session file listed
  // (the optimistic local removal drops it from the half-open filter), while
  // archiving flips its badge. Both resolve 'stay', so list reactivity handles
  // removal.

  async function swipeClose(): Promise<SwipeActionOutcome> {
    closeSession(session.id);
    return 'stay';
  }

  async function swipeArchive(): Promise<SwipeActionOutcome> {
    await setArchived(!session.archived);
    return 'stay';
  }

  async function deleteSession() {
    try {
      if (isActive) {
        closeSession(session.id);
      }
      await connection.send({
        type: 'delete_session',
        workspacePath,
        sessionId: session.id,
      });
    } catch (e) {
      console.error('Failed to delete session:', e);
    }
    showDeleteDialog = false;
  }
</script>

{#if invitees}
  <InviteToChatDialog sessionId={session.id} users={invitees} onClose={() => (invitees = null)} />
{/if}

<SessionRenameDialog sessionId={session.id} {workspacePath} sessionName={session.name ?? null} displayName={displayName()}>
  {#snippet children({ openRenameDialog })}
    <SwipeableCard
      contextMenu={false}
      actionLeft={isActive ? { label: 'Close', icon: X, onAction: swipeClose } : undefined}
      actionRight={{
        label: session.archived ? 'Unarchive' : 'Archive',
        icon: session.archived ? Undo2 : Archive,
        onAction: swipeArchive,
      }}
    >
      <ContextMenu.Root>
        <ContextMenu.Trigger class="bg-background w-full">
          <button
            class="active:bg-sidebar-accent/80 w-full rounded-md px-3 py-2 text-left transition-colors active:scale-[0.97] max-md:min-h-11 max-md:py-2.5 {isActive
              ? 'bg-sidebar-accent'
              : 'hover:bg-sidebar-accent'}"
            onclick={openSession}
          >
            <div class="flex items-center gap-2">
              <div class="min-w-0 flex-1">
                <div class="flex items-center gap-2">
                  <div class="text-sidebar-foreground min-w-0 flex-1 truncate text-sm font-medium {session.archived ? 'opacity-70' : ''}">
                    {displayName()}
                  </div>
                  {#if session.archived}
                    <span class="bg-muted text-muted-foreground shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium tracking-wide uppercase">Archived</span>
                  {/if}
                </div>
                {#if cwdLabel}
                  <div class="text-muted-foreground mt-0.5 truncate text-xs italic {session.archived ? 'opacity-70' : ''}" title={session.cwd}>
                    {cwdLabel}
                  </div>
                {/if}
                <div class="text-muted-foreground mt-0.5 flex items-center gap-2 text-xs {session.archived ? 'opacity-70' : ''}">
                  <span>{session.messageCount} msg{session.messageCount !== 1 ? 's' : ''}</span>
                  <span>·</span>
                  <span>{formatRelativeTime(session.modified)}</span>
                </div>
              </div>
              {#if isActive}
                <div class="bg-status-connected size-2 shrink-0 rounded-full"></div>
              {/if}
            </div>
          </button>
        </ContextMenu.Trigger>
        <ContextMenu.Portal>
          <ContextMenu.Content class="bg-popover text-popover-foreground ring-foreground/10 z-50 min-w-36 overflow-hidden rounded-lg p-1 shadow-md ring-1">
            <ContextMenu.Item
              class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
              onSelect={openRenameDialog}
            >
              <Pencil class="size-4" />
              Rename session
            </ContextMenu.Item>
            <ContextMenu.Item
              class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
              onSelect={() => void listSessionHistories()}
            >
              <GitBranch class="size-4" />
              View session changes
            </ContextMenu.Item>
            {#if isActive}
              {#await listSessionInvitees(session.id).catch(() => []) then users}
                {#if users.length}
                  <ContextMenu.Item
                    class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
                    onSelect={() => (invitees = users)}
                  >
                    <UserPlus class="size-4" /> Invite to chat
                  </ContextMenu.Item>
                {/if}
              {/await}
              <ContextMenu.Item
                class="focus:bg-destructive/10 dark:focus:bg-destructive/20 text-destructive flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
                onSelect={() => {
                  void swipeClose();
                }}
              >
                <X class="size-4" />
                Close session
              </ContextMenu.Item>
            {/if}
            <ContextMenu.Item
              class="focus:bg-accent focus:text-accent-foreground flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
              onSelect={() => {
                void setArchived(!session.archived);
              }}
            >
              {#if session.archived}
                <Undo2 class="size-4" />
                Unarchive session
              {:else}
                <Archive class="size-4" />
                Archive session
              {/if}
            </ContextMenu.Item>
            <ContextMenu.Item
              class="focus:bg-destructive/10 dark:focus:bg-destructive/20 text-destructive flex cursor-default items-center gap-2 rounded-md px-2 py-1.5 text-sm outline-hidden select-none max-md:min-h-11 max-md:px-3"
              onSelect={() => {
                showDeleteDialog = true;
              }}
            >
              <Trash2 class="size-4" />
              Delete session
            </ContextMenu.Item>
          </ContextMenu.Content>
        </ContextMenu.Portal>
      </ContextMenu.Root>
    </SwipeableCard>
  {/snippet}
</SessionRenameDialog>

<Dialog.Root bind:open={showHistoryDialog}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Session changes</Dialog.Title>
      <Dialog.Description>Select a recorded checkout history.</Dialog.Description>
    </Dialog.Header>
    {#if historyLoading}
      <p class="text-muted-foreground text-sm">Loading session changes…</p>
    {:else if historyError}
      <p role="alert" class="text-destructive text-sm">{historyError}</p>
    {:else if histories.length === 0}
      <p class="text-muted-foreground text-sm">No session changes have been recorded yet.</p>
    {:else}
      <ul class="grid gap-1">
        {#each histories as history (history.id)}
          <li>
            <a
              class="hover:bg-accent focus-visible:ring-ring block rounded-md px-3 py-2 text-sm outline-none focus-visible:ring-2"
              href={resolve(reviewHref(session.id, history.id).slice(1) as `change-history/${string}/${string}`)}
              onclick={() => onSessionSelect?.()}
            >
              <span class="font-medium">{history.kind === 'root' ? 'Session changes' : history.checkouts.map((checkout) => checkout.label).join(', ')}</span>
              {#if history.kind === 'checkout'}<span class="text-muted-foreground block text-xs">Outside checkout</span>{/if}
            </a>
          </li>
        {/each}
      </ul>
    {/if}
  </Dialog.Content>
</Dialog.Root>

<Dialog.Root bind:open={showDeleteDialog}>
  <Dialog.Content showCloseButton={false}>
    <Dialog.Header>
      <Dialog.Title>Delete session</Dialog.Title>
      <Dialog.Description>This will permanently delete this session file. This cannot be undone.</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (showDeleteDialog = false)}>Cancel</Button>
      <Button variant="destructive" onclick={deleteSession}>Delete</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
