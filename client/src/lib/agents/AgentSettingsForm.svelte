<script lang="ts">
  import type { PolicyLevel } from './agent-policy.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import ParticipantIconPicker from './ParticipantIconPicker.svelte';
  import type { AgentSettingsValues, ConversationMember } from '@pimote/shared';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import AgentPolicy from './AgentPolicy.svelte';
  import { extrasText, type AgentDraft } from './agent-settings.svelte.js';

  let {
    draft,
    defaults,
    agent,
    search,
    overridesOnly,
    saving,
  }: {
    draft: AgentDraft;
    defaults?: AgentSettingsValues;
    agent?: ConversationMember;
    search: string;
    overridesOnly: boolean;
    saving: boolean;
  } = $props();
  const id = $props.id();
  const snapshot = $derived(draft.snapshot);
  const local = $derived(!!snapshot.agentId);
  const term = $derived(search.trim().toLowerCase());
  const filtered = $derived(!!term || overridesOnly);
  let expanded = $state(false);
  const shared = $derived(defaults && extrasText(defaults));
  const extras = [
    { key: 'skills', title: 'Skill paths', hint: '.agents/skills is included automatically.' },
    { key: 'extensions', title: 'Extension paths', hint: 'Use one JavaScript or TypeScript file per line.' },
    { key: 'mcpServers', title: 'MCP servers', hint: 'Enter a JSON object with a unique name for each server.' },
  ] as const;
  const visibleExtras = $derived(extras.filter(({ key, title }) => matches(`Skills and extensions ${key} ${title} trusted extras approval`)));
  function matches(text: string) {
    return !overridesOnly && text.toLowerCase().includes(term);
  }
</script>

{#snippet policy(level?: PolicyLevel)}
  <AgentPolicy settings={draft.settings} {defaults} models={snapshot.models} {search} {overridesOnly} {level} onChange={(next) => (draft.settings = next)} />
{/snippet}

<fieldset disabled={saving} class="fields">
  {#if snapshot.agentId && matches(`Profile icon avatar portrait name description instructions SOUL.md ${draft.initial.name} ${draft.initial.description}`)}
    <section>
      <h2 class="flex items-baseline justify-between gap-2">
        Profile{#if agent}<span class="text-muted-foreground truncate text-sm font-normal">@{agent.handle}</span>{/if}
      </h2>
      <div class="group">
        <ParticipantIconPicker kind="agent" id={snapshot.agentId} bind:icon={draft.icon} />
        <div class="grid gap-3 border-b py-3.5 @lg:grid-cols-[minmax(120px,30%)_minmax(0,1fr)]">
          <label>Name<input type="text" required readonly={snapshot.manager} bind:value={draft.text.name} /></label>
          <label>Description<input type="text" bind:value={draft.text.description} /></label>
        </div>
        <details open={!!term && matches('instructions SOUL.md')}>
          <summary>Instructions <span class="text-muted-foreground float-right font-normal">SOUL.md</span></summary>
          <textarea aria-label="SOUL.md" rows="7" bind:value={draft.text.soul}></textarea>
        </details>
      </div>
    </section>
  {/if}
  {@render policy(filtered ? undefined : 'basic')}

  {#if local && matches(`Workspace affinity paths globs patterns workspaces ${draft.initial.workspaces}`)}
    <section>
      <h2><label for={id}>Workspace affinity</label></h2>
      <div class="group py-3.5">
        <textarea {id} rows="2" placeholder="~/repos/pimote&#10;**/web-*" spellcheck="false" autocapitalize="none" bind:value={draft.text.workspaces}></textarea>
        <small>Suggest this Agent for matching workspaces. Enter one path or pattern per line.</small>
      </div>
    </section>
  {/if}
  {#if local && conversationDirectory.teams.length && matches(`Teams membership workspace affinity ${conversationDirectory.teams.map((team) => team.name).join(' ')}`)}
    <section>
      <h2>Teams</h2>
      <div class="group pb-3.5">
        {#each conversationDirectory.teams as team (team.id)}
          <label class="flex min-h-11 cursor-pointer items-center gap-2.5 py-2 wrap-anywhere not-first:border-t">
            <input type="checkbox" aria-label={team.name} class="size-4 shrink-0 accent-(--link)" checked={draft.checked(team)} onchange={() => draft.toggle(team)} />
            {team.name}
            <code class="text-muted-foreground ml-auto max-w-1/2 text-right text-xs font-normal">{team.workspaces.join(', ')}</code>
          </label>
        {/each}
        <small>Joining a Team adds the Agent to its board and suggests it in the workspaces listed here.</small>
      </div>
    </section>
  {/if}

  {#if !filtered}
    <button
      type="button"
      class="hover:bg-accent flex min-h-12 w-full cursor-pointer items-center justify-between rounded-xl border px-4 font-semibold tracking-tight"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
    >
      Advanced
      <ChevronDown class={expanded ? 'size-4 rotate-180' : 'size-4'} />
    </button>
    {#if expanded}
      {@render policy('advanced')}
    {/if}
  {/if}

  {#if visibleExtras.length && (filtered || expanded || snapshot.requiresApproval)}
    <section>
      <h2>Skills and extensions</h2>
      <div class="group pb-3.5">
        {#each snapshot.requiresApproval ? extras : visibleExtras as { key, title, hint } (key)}
          <details class="not-first:border-t" open={!!term || (snapshot.requiresApproval && !!draft.initial[key])}>
            <summary>{title}</summary>
            {#if shared?.[key]}
              <small>All Agents</small>
              <pre class="my-1 max-h-48 overflow-auto text-[13px] wrap-anywhere whitespace-pre-wrap">{shared[key]}</pre>
            {/if}
            <textarea
              aria-label={title}
              rows={key === 'mcpServers' ? 5 : 3}
              spellcheck="false"
              autocapitalize="none"
              placeholder={key === 'mcpServers' ? '{}' : local ? 'Add paths for this Agent' : 'Add paths for all Agents'}
              oninput={() => (draft.approve = false)}
              bind:value={draft.text[key]}></textarea>
            <small>{hint}</small>
          </details>
        {/each}
        {#if agent?.workspacePath}
          <code class="text-muted-foreground block text-xs wrap-anywhere">{agent.workspacePath}</code>
        {/if}
        {#if snapshot.requiresApproval}
          <label class="mt-2 flex min-h-11 cursor-pointer items-center gap-2.5 rounded-lg border p-3">
            <input type="checkbox" class="size-4 shrink-0 accent-(--link)" bind:checked={draft.approve} />
            Approve all additions for this Agent on save. Review the files and servers first.
          </label>
        {:else if local}
          <small>Saving changes to these additions approves them for this Agent. Shared tools stay available.</small>
        {:else}
          <small>Use absolute paths or start with ~/. Only add trusted tools.</small>
        {/if}
      </div>
    </section>
  {/if}
  {#if !local && (filtered || expanded) && matches('Server only embeddings providers credentials Brave Search BRAVE_API_KEY')}
    <section>
      <h2>Server only</h2>
      <div class="group divide-y">
        <div class="flex items-center justify-between gap-4 py-3.5">
          <div>Embeddings<small>Switching models may require rebuilding the search index for every Agent.</small></div>
          <div class="max-w-1/2 shrink-0 text-right wrap-anywhere">
            {#if snapshot.embedding}{snapshot.embedding.model} · {snapshot.embedding.dimensions} dimensions{:else}Not configured{/if}
          </div>
        </div>
        <div class="flex items-center justify-between gap-4 py-3.5">
          <div>Brave Search<small>BRAVE_API_KEY</small></div>
          {snapshot.braveAvailable ? 'Connected' : 'Not configured'}
        </div>
      </div>
    </section>
  {/if}
  <p class="text-muted-foreground hidden py-5 text-center only:block">{term ? 'No matching settings.' : local ? 'All settings inherited.' : 'Using defaults.'}</p>
</fieldset>

<style>
  .fields {
    display: flex;
    flex-direction: column;
    gap: 1.375rem;
    min-width: 0;
  }
  .fields :global(h2) {
    margin: 0 0 0.5rem 0.125rem;
    font-weight: 600;
    letter-spacing: -0.02em;
  }
  .fields :global(.group) {
    border: 1px solid var(--border);
    border-radius: 0.75rem;
    background: var(--sidebar);
    padding-inline: 0.875rem;
  }
  @container (min-width: 32rem) {
    .fields :global(.group) {
      padding-inline: 1rem;
    }
  }
  .group label,
  summary {
    font-size: 0.8125rem;
    font-weight: 540;
    min-width: 0;
  }
  label:has(:checked) code {
    color: var(--link);
  }
  details {
    padding-block: 0.875rem;
  }
  summary {
    cursor: pointer;
  }
  input[type='text'],
  textarea {
    display: block;
    width: 100%;
    min-width: 0;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    padding: 0.5rem 0.625rem;
    font-weight: 400;
    outline-color: var(--link);
  }
  input[type='text'],
  details textarea {
    margin-top: 0.375rem;
  }
  textarea {
    font: 0.8125rem/1.55 var(--font-mono);
    resize: vertical;
  }
  @media (width < 768px) {
    input[type='text'],
    textarea {
      font-size: 1rem;
    }
  }
  small {
    display: block;
    margin-top: 0.5rem;
    font-size: 0.75rem;
    line-height: 1.55;
    color: var(--muted-foreground);
  }
</style>
