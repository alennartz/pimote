<script lang="ts">
  import type { HTMLButtonAttributes } from 'svelte/elements';
  import { getAbortSignal } from 'svelte';
  import ActionMenu, { type ActionItem } from '#lib/home/ActionMenu.svelte';
  import { openUsersLabel } from '#lib/home/open-users.js';
  import { rotation } from '#lib/stores/rotation.svelte.js';
  import { rotationGesture } from './rotation-gesture.js';
  import { archiveChoices, groupColor, rotationView } from './rotation-view.js';
  import RotationParking from './RotationParking.svelte';
  import MessageSquare from '@lucide/svelte/icons/message-square';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import Clock from '@lucide/svelte/icons/clock';
  import { resolve } from '$app/paths';
  import type { ChangeHistorySummary, ListChangeHistoriesResponseData, ConversationInfo } from '@pimote/shared';
  import { reviewHref } from '#lib/change-history/route.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { shortSessionId } from '#lib/session-summary.js';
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
  import { getHarnessLabel, hasSessionFeature } from '#lib/session-harness.js';
  import SwipeableCard from './SwipeableCard.svelte';
  import type { SwipeActionOutcome } from './swipe-action.js';
  import SessionRenameDialog from './SessionRenameDialog.svelte';

  interface Props {
    session: ConversationInfo;
    workspacePath: string;
    onOpen?: () => void;
    readOnly?: boolean;
    hideDelete?: boolean;
    compact?: boolean;
    control?: HTMLButtonAttributes;
  }

  let { session, workspacePath, control, onOpen, readOnly = false, hideDelete = false, compact = false }: Props = $props();

  const isActive = $derived(sessionRegistry.isActiveSession(session.id));
  const queueRow = $derived(isActive ? rotation.snapshot.rows.find((row) => row.sessionId === session.id) : undefined);
  const phase = $derived(queueRow?.park ? 'parked' : queueRow?.phase);
  const queueArchive = $derived.by(() => {
    const open = sessionRegistry.getSessionState(session.id);
    return queueRow && open ? archiveChoices(queueRow, open)[0] : undefined;
  });
  const abort = $derived(!session.archived && (queueArchive ? !!queueArchive.action.abort : session.liveStatus === 'working'));
  const openUsers = $derived.by(() => {
    const users = session.openUsers ?? [];
    const me = userIdentity.connectionName;
    return openUsersLabel(compact && isActive && !users.includes(me) ? [me, ...users] : users);
  });
  const status = $derived.by(() => {
    if (session.archived) return 'Archived';
    if (readOnly) return 'Read only';
    if (!isActive && !openUsers && (session.openUsers || !session.liveStatus)) return 'Closed';
    return ['Open', openUsers, phase && phase[0].toUpperCase() + phase.slice(1)].filter(Boolean).join(' · ');
  });

  /** Shorten a cwd path to at most the last 2 segments, with … prefix when truncated. */
  function shortenCwd(cwd: string): string {
    const segments = cwd.split('/').filter(Boolean);
    if (segments.length <= 2) return cwd;
    return '…/' + segments.slice(-2).join('/');
  }

  const cwdLabel = $derived(session.cwd && session.cwd !== workspacePath ? shortenCwd(session.cwd) : null);

  let invitees = $state<string[] | null>(null);
  let menuVisible = $state(false);
  let rowActions = $state<ActionMenu>();
  let availableInvitees = $state<string[]>([]);
  let showParking = $state(false);
  let showDeleteDialog = $state(false);
  let actionError = $state('');
  $effect(() => {
    availableInvitees = [];
    if (!menuVisible || !isActive || readOnly || !hasSessionFeature(session, 'sharedChat')) return;
    const signal = getAbortSignal();
    void listSessionInvitees(session.id)
      .then((users) => {
        if (!signal.aborted) availableInvitees = users;
      })
      .catch(() => {});
  });

  function sessionActions(rename: () => void): ActionItem[] {
    const items: ActionItem[] = [];
    if (!session.durable && !readOnly) items.push({ label: 'Rename conversation', icon: Pencil, run: rename });
    if (!session.durable && hasSessionFeature(session, 'changeHistory'))
      items.push({ label: 'View conversation changes', icon: GitBranch, run: () => void listSessionHistories() });
    if (!readOnly && isActive) {
      const users = availableInvitees;
      if (users.length) items.push({ label: 'Invite to chat', icon: UserPlus, run: () => (invitees = users) });
      if (queueRow) {
        items.push(
          queueRow.park
            ? { label: 'Unpark conversation', icon: Clock, run: () => void rotation.act({ op: 'park', sessionId: session.id, park: null }) }
            : { label: 'Park conversation…', icon: Clock, run: () => (showParking = true) },
        );
      }
      items.push({ label: 'Close conversation', icon: X, run: () => closeSession(session.id) });
    }
    if (session.durable) return items;
    items.push({
      label: session.archived ? 'Unarchive conversation' : abort ? 'Abort and archive' : 'Archive conversation',
      icon: session.archived ? Undo2 : Archive,
      run: () => void setArchived(!session.archived),
    });
    if (!readOnly && !hideDelete && hasSessionFeature(session, 'delete'))
      items.push({ label: 'Delete conversation', icon: Trash2, destructive: true, separator: true, run: () => (showDeleteDialog = true) });
    return items;
  }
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
      if (!response.success) throw new Error(response.error ?? 'Conversation changes are unavailable.');
      const data = response.data as ListChangeHistoriesResponseData | undefined;
      if (!data || !Array.isArray(data.histories)) throw new Error('Conversation changes are unavailable.');
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog) histories = data.histories;
    } catch (error) {
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog)
        historyError = error instanceof Error ? error.message : 'Conversation changes are unavailable.';
    } finally {
      if (historyRequest.version === version && session.id === rootId && showHistoryDialog) historyLoading = false;
    }
  }

  function displayName(): string {
    if (session.name) return session.name;
    if (session.firstMessage) {
      return session.firstMessage.length > 60 ? session.firstMessage.slice(0, 60) + '…' : session.firstMessage;
    }
    return `Conversation ${shortSessionId(session.id)}`;
  }

  async function openSession() {
    actionError = '';
    if (onOpen) return onOpen();
    if (readOnly) return;
    const sessionId = session.id;
    try {
      if (isActive) {
        switchToSession(sessionId);
      } else {
        // The server rejects a soft open of an archived session (DR-068). A
        // click is an explicit user action: unarchive first, then open.
        if (session.archived && !(await setArchived(false))) return;
        if (!(await openExistingSession(sessionId, workspacePath, { switchTo: true, harness: session }))) {
          actionError = 'Could not open conversation.';
          return;
        }
      }
      sessionRegistry.stageWorkspaceShare(sessionId);
    } catch (e) {
      actionError = e instanceof Error ? e.message : 'Could not open conversation.';
    }
  }

  async function setArchived(archived: boolean): Promise<boolean> {
    actionError = '';
    if (archived && queueArchive) {
      const accepted = await rotation.act(queueArchive.action);
      if (!accepted) actionError = rotation.error ?? 'Could not archive conversation.';
      return accepted;
    }
    try {
      const response = await connection.send({
        type: 'archive_session',
        ...(abort && { abort: true }),
        workspacePath,
        sessionIds: [session.id],
        archived,
      });
      if (!response.success) {
        actionError = response.error ?? 'Could not update archive state.';
        return false;
      }
      if (archived && isActive) {
        closeSession(session.id);
      }
      return true;
    } catch (e) {
      actionError = e instanceof Error ? e.message : 'Could not update archive state.';
      return false;
    }
  }

  async function swipeClose(): Promise<SwipeActionOutcome> {
    closeSession(session.id);
    return 'stay';
  }

  async function swipeArchive(): Promise<SwipeActionOutcome> {
    await setArchived(!session.archived);
    return 'stay';
  }

  async function deleteSession() {
    actionError = '';
    try {
      const response = await connection.send({
        type: 'delete_session',
        workspacePath,
        sessionId: session.id,
      });
      if (!response.success) throw new Error(response.error ?? 'Could not delete conversation.');
      if (isActive) closeSession(session.id);
    } catch (e) {
      actionError = e instanceof Error ? e.message : 'Could not delete conversation.';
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
      actionLeft={!readOnly && isActive ? { label: 'Close', icon: X, onAction: swipeClose } : undefined}
      actionRight={session.durable
        ? undefined
        : {
            label: session.archived ? 'Unarchive' : abort ? 'Abort and archive' : 'Archive',
            requireTap: abort,
            icon: session.archived ? Undo2 : Archive,
            onAction: swipeArchive,
          }}
    >
      <div class="bg-background hover:bg-accent md:hover:bg-accent flex w-full items-center gap-0.5 md:rounded-lg md:bg-transparent">
        <button
          {...control}
          class="flex min-h-11 min-w-0 flex-1 cursor-pointer items-center rounded-lg py-1.5 text-left select-none {compact ? 'gap-1.5 px-1 text-[13px]' : 'gap-2.5 px-2 text-sm'}"
          data-home-result
          onclick={openSession}
          {@attach rotationGesture('row', (anchor) => rowActions?.open(anchor))}
        >
          <MessageSquare class="size-4 shrink-0 {compact && phase && !session.archived ? groupColor[phase] : 'text-muted-foreground'}" />
          <span class="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span class={compact ? 'md:line-clamp-2' : 'block font-medium md:truncate'} class:opacity-60={session.archived} title={displayName()}>{displayName()}</span>
            {#if compact}
              <span class="text-muted-foreground flex items-center gap-1.5 text-xs">
                {#if session.archived}
                  <span>Archived</span>
                {:else if openUsers}
                  <span class="wrap-anywhere md:truncate" title={openUsers}>{openUsers}</span>
                {/if}
                {#if !session.durable}<span class="truncate not-first:border-l not-first:pl-1.5">{getHarnessLabel(session)}</span>{/if}
                <time class="shrink-0 tabular-nums not-first:border-l not-first:pl-1.5" datetime={session.modified}>{formatRelativeTime(session.modified)}</time>
              </span>
            {:else}
              {#if cwdLabel}
                <span class="text-muted-foreground block truncate text-xs italic" title={session.cwd}>{cwdLabel}</span>
              {/if}
              <span class="text-muted-foreground block text-xs">
                {status}{#if !session.durable}
                  · {getHarnessLabel(session)}{/if} · {session.messageCount} msg{session.messageCount !== 1 ? 's' : ''} · {formatRelativeTime(session.modified)}
              </span>
            {/if}
          </span>
        </button>
        {#if !session.durable || (isActive && !readOnly)}
          <ActionMenu
            class="hover:bg-transparent {compact ? 'size-8 max-md:h-11 max-md:w-9' : ''}"
            bind:this={rowActions}
            bind:visible={menuVisible}
            label="Options for {displayName()}"
            items={sessionActions(openRenameDialog)}
          />
        {/if}
      </div>
    </SwipeableCard>
  {/snippet}
</SessionRenameDialog>

{#if actionError}
  <p role="alert" class="text-destructive px-2 text-sm wrap-anywhere">{actionError}</p>
{/if}

{#if showParking}
  {@const entry = rotationView().entries.get(session.id)}
  {#if entry}
    <Dialog.Root bind:open={showParking}>
      <Dialog.Content class="gap-2 text-sm max-md:top-auto max-md:bottom-0 max-md:max-w-full max-md:translate-y-0 max-md:rounded-b-none">
        <Dialog.Header><Dialog.Title>Park conversation</Dialog.Title></Dialog.Header>
        <RotationParking {entry} dismiss={() => (showParking = false)} />
      </Dialog.Content>
    </Dialog.Root>
  {/if}
{/if}

<Dialog.Root bind:open={showHistoryDialog}>
  <Dialog.Content>
    <Dialog.Header>
      <Dialog.Title>Conversation changes</Dialog.Title>
      <Dialog.Description>Select a recorded checkout history.</Dialog.Description>
    </Dialog.Header>
    {#if historyLoading}
      <p class="text-muted-foreground text-sm">Loading conversation changes…</p>
    {:else if historyError}
      <p role="alert" class="text-destructive text-sm">{historyError}</p>
    {:else if histories.length === 0}
      <p class="text-muted-foreground text-sm">No conversation changes have been recorded yet.</p>
    {:else}
      <ul class="grid gap-1">
        {#each histories as history (history.id)}
          <li>
            <a
              class="hover:bg-accent focus-visible:ring-ring block rounded-md px-3 py-2 text-sm outline-none focus-visible:ring-2"
              href={resolve(reviewHref(session.id, history.id).slice(1) as `change-history/${string}/${string}`)}
            >
              <span class="font-medium">{history.kind === 'root' ? 'Conversation changes' : history.checkouts.map((checkout) => checkout.label).join(', ')}</span>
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
      <Dialog.Title>Delete conversation</Dialog.Title>
      <Dialog.Description>This will permanently delete this conversation file. This cannot be undone.</Dialog.Description>
    </Dialog.Header>
    <Dialog.Footer>
      <Button variant="outline" onclick={() => (showDeleteDialog = false)}>Cancel</Button>
      <Button variant="destructive" onclick={deleteSession}>Delete</Button>
    </Dialog.Footer>
  </Dialog.Content>
</Dialog.Root>
