<script lang="ts">
  import type { WorkspaceInfo, WorkspaceMemberInfo } from '@pimote/shared';
  import { SvelteSet } from 'svelte/reactivity';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
  import WorkspaceNatureIcon, { workspaceIconKind, workspaceKindLabels } from './WorkspaceNatureIcon.svelte';
  import MemberPicker from './MemberPicker.svelte';
  import X from '@lucide/svelte/icons/x';

  /**
   * Hub member management dialog body (plan: 0.15-2 dashboard workspace UX).
   * The host owns `Dialog.Root`/`Dialog.Content`. Current members get remove
   * buttons; a shared `MemberPicker` over discovered workspaces minus current
   * members adds on toggle. The store's `workspaces_changed` delta refreshes
   * both lists — this component holds no workspace state of its own.
   */
  let { hub }: { hub: WorkspaceInfo } = $props();

  let error = $state('');
  /** Paths with an add in flight — the picker's selection view. */
  const addingPaths = new SvelteSet<string>();
  /** Paths with a remove in flight — the row's button disables. */
  const removingPaths = new SvelteSet<string>();

  const members = $derived(hub.members ?? []);
  const worktreeHub = $derived(hub.hub?.representation === 'worktree');
  /** Intro wording follows the hub layout: symlinks describe the shortcut
   *  shape, worktrees name the nested checkouts. */
  const kind = $derived(hub.nature === 'persona' ? 'team' : 'hub');
  const intro = $derived(
    worktreeHub
      ? `${workspaceKindLabels[kind]} basics: a ${kind} is a workspace composed of members. Code members use detached worktrees here; persona members use symlinks.`
      : `${workspaceKindLabels[kind]} basics: a ${kind} is a workspace composed of shortcuts to its members.`,
  );
  /** What a newly added code member becomes in this hub. */
  const addNote = $derived(worktreeHub ? 'Code members join as detached worktrees.' : 'Code members join as symlinks.');
  /** One path line per member: canonical source, nested checkout when the
   *  member is a worktree, and the member's representation. */
  function memberDetail(member: WorkspaceMemberInfo): string {
    const checkout = member.worktreePath ? ` · ${member.worktreePath}` : '';
    const shape = member.representation === 'worktree' ? 'detached worktree' : 'symlink';
    return `${member.path}${checkout} · ${shape}`;
  }
  const memberPaths = $derived(new Set(members.map((member) => member.path)));
  /** Eligible as a member: not the hub, not already a member. A workspace the
   *  server lists qualifies whether or not it exists on disk yet. */
  const eligible = (workspace: WorkspaceInfo) => workspace.path !== hub.path && !memberPaths.has(workspace.path);
  const candidates = $derived(workspaceStore.workspaces.filter(eligible));
  /** Server search results through the same eligibility filter as the rows. */
  const searchCandidates = (query: string) => workspaceStore.searchCandidates(query).then((rows) => rows.filter(eligible));

  function errorMessage(reason: unknown, fallback: string): string {
    return reason instanceof Error ? reason.message : fallback;
  }

  async function addMember(path: string) {
    // The add fires on toggle and the success delta arrives later: a second
    // toggle mid-flight must not send a duplicate add.
    if (addingPaths.has(path)) return;
    error = '';
    addingPaths.add(path);
    try {
      await workspaceStore.addHubMember(hub.path, path);
    } catch (reason) {
      error = errorMessage(reason, `Failed to add ${kind} member`);
    } finally {
      addingPaths.delete(path);
    }
  }

  async function removeMember(member: WorkspaceMemberInfo) {
    if (removingPaths.has(member.path)) return;
    error = '';
    removingPaths.add(member.path);
    try {
      await workspaceStore.removeHubMember(hub.path, member.path);
    } catch (reason) {
      error = errorMessage(reason, `Failed to remove ${kind} member`);
    } finally {
      removingPaths.delete(member.path);
    }
  }
</script>

<div class="flex flex-col gap-4">
  <p class="text-muted-foreground text-sm">{intro}</p>

  <div class="flex flex-col gap-1.5">
    <div class="text-muted-foreground text-xs font-medium">Members</div>
    {#if members.length === 0}
      <div class="text-muted-foreground px-3 py-2 text-sm">No members yet.</div>
    {:else}
      <div class="border-border max-h-60 overflow-y-auto rounded-md border">
        <div class="flex flex-col p-1">
          {#each members as member (member.path)}
            <div class="hover:bg-accent flex items-center gap-2 rounded-md px-3 py-2 transition-colors">
              <WorkspaceNatureIcon kind={workspaceIconKind({ nature: member.nature, shortcutCount: 0 })} class="text-muted-foreground size-4 shrink-0" />
              <div class="min-w-0 flex-1">
                <div class="truncate text-sm font-medium">{member.name}</div>
                <div class="text-muted-foreground truncate text-xs">{memberDetail(member)}</div>
              </div>
              <button
                type="button"
                class="hover:text-destructive text-muted-foreground shrink-0 rounded-md p-1 transition-colors"
                aria-label="Remove {member.name}"
                disabled={removingPaths.has(member.path)}
                onclick={() => void removeMember(member)}
              >
                <X class="size-4" />
              </button>
            </div>
          {/each}
        </div>
      </div>
    {/if}
  </div>

  <div class="flex flex-col gap-1.5">
    <div class="text-muted-foreground text-xs font-medium">Add member</div>
    <MemberPicker {candidates} selectedPaths={[...addingPaths]} onToggle={(path) => void addMember(path)} search={searchCandidates} />
    <p class="text-muted-foreground text-xs">{addNote}</p>
  </div>

  {#if error}
    <p class="text-destructive text-sm">{error}</p>
  {/if}
</div>
