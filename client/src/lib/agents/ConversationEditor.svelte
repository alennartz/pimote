<script lang="ts">
  import AgentIcon from '#lib/agents/AgentIcon.svelte';
  import { untrack } from 'svelte';
  import type { ConversationMember, TeamInfo } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import { matches, openConversation } from './directory.js';

  let { team, agent, onClose }: { team?: TeamInfo; agent?: ConversationMember; onClose: () => void } = $props();
  const creating = $derived(!team && !agent);
  const key = (member: ConversationMember) => member.kind + ':' + member.id;
  const self = (member: ConversationMember) => member.kind === 'human' && member.id === userIdentity.connectionName;
  const people = $derived.by(() => {
    const directory = [...conversationDirectory.humans, ...conversationDirectory.agents];
    const known = new Set(directory.map(key));
    return [...directory, ...(team?.members ?? []).filter((member) => !known.has(key(member)))];
  });
  const draftTeam = untrack(() => team);
  let name = $state(draftTeam?.name ?? '');
  let globs = $state(untrack(() => (draftTeam?.workspaces ?? agent?.workspaces ?? []).join('\n')));
  let selected = $state(draftTeam?.members.map(key) ?? []);
  let query = $state('');
  let error = $state('');
  let busy = $state(false);
  let created = $state.raw<TeamInfo>();
  const members = $derived(people.filter((member) => self(member) || selected.includes(key(member))));

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (busy) return;
    busy = true;
    error = '';
    const workspaces = Array.from(
      new Set(
        globs
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean),
      ),
    );
    try {
      if (agent) {
        await conversationDirectory.saveAgentAffinity(agent.id, workspaces);
      } else if (draftTeam) {
        await conversationDirectory.saveTeam({ teamId: draftTeam.id, revision: draftTeam.revision, name: name.trim(), members, workspaces });
      } else {
        created ??= await conversationDirectory.saveTeam({ name: name.trim(), members, workspaces });
        await openConversation(created);
      }
      onClose();
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save changes.';
    } finally {
      busy = false;
    }
  }
</script>

<form class="flex min-w-0 flex-col gap-4" onsubmit={save}>
  {#if created}
    <p class="wrap-anywhere">{created.name}</p>
  {:else}
    {#if !agent}
      <label class="flex flex-col gap-1.5 font-medium">
        Team name
        <Input required pattern=".*\S.*" bind:value={name} />
      </label>
      <fieldset class="flex min-w-0 flex-col gap-2">
        <legend class="mb-2 font-medium">Members · {members.length}</legend>
        <Input
          type="search"
          aria-label="Find members"
          placeholder="Find people and agents…"
          bind:value={query}
          autocapitalize="none"
          onkeydown={(event) => {
            if (event.key === 'Enter') event.preventDefault();
          }}
        />
        <div class="max-h-[min(32dvh,17rem)] [scrollbar-width:thin] overflow-y-auto overscroll-contain">
          {#each people.filter((member) => matches(member, query)) as member (key(member))}
            <label class="hover:bg-accent flex min-h-10 items-center gap-2 rounded-md px-2 max-md:min-h-11">
              <input
                type="checkbox"
                aria-label={member.name}
                class="accent-primary size-4 shrink-0"
                disabled={self(member)}
                checked={self(member) || selected.includes(key(member))}
                onchange={(event) => (selected = event.currentTarget.checked ? [...selected, key(member)] : selected.filter((k) => k !== key(member)))}
              />
              {#if member.kind === 'agent'}<AgentIcon id={member.id} />{/if}
              <span class="min-w-0 flex-1 truncate">{member.name}</span>
              <span class="text-muted-foreground max-w-1/2 truncate text-xs">@{member.handle} · {self(member) ? 'You' : member.kind === 'human' ? 'Human' : 'Agent'}</span>
            </label>
          {:else}
            <p class="text-muted-foreground p-2">{conversationDirectory.loading ? 'Loading…' : 'No matches'}</p>
          {/each}
        </div>
      </fieldset>
    {/if}
    <label class="flex flex-col gap-1.5 font-medium">
      Workspace affinity
      <textarea
        rows="3"
        class="border-input focus-visible:border-ring focus-visible:ring-ring/50 w-full rounded-lg border bg-transparent px-2.5 py-1.5 font-mono text-base font-normal outline-none focus-visible:ring-3 md:text-sm"
        bind:value={globs}
        spellcheck="false"
        placeholder="**/pimote&#10;**/pimote-*"
        autocapitalize="none"></textarea>
      <span class="text-muted-foreground text-xs font-normal">One workspace path glob per line.</span>
    </label>
  {/if}
  {#if error || conversationDirectory.error}<p class="text-destructive" role="alert">{error || conversationDirectory.error}</p>{/if}
  <div class="flex justify-end gap-2">
    <Button type="button" variant="outline" onclick={onClose} disabled={busy}>Cancel</Button>
    <Button type="submit" disabled={busy || !conversationDirectory.loaded || !!conversationDirectory.error}>
      {created ? 'Open conversation' : creating ? 'Create team' : 'Save'}
    </Button>
  </div>
</form>
