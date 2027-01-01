<script lang="ts">
  import { getAbortSignal, tick, untrack } from 'svelte';
  import { MAX_TASK_GOAL_LENGTH } from '@pimote/shared';
  import type { TaskChoice, TaskOverride, TaskRequest, TaskWorkspace } from '@pimote/shared';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import WorkspaceNatureIcon from '#lib/components/WorkspaceNatureIcon.svelte';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskPicker, { shortRef, type Choice } from './TaskPicker.svelte';

  let {
    primary,
    tasks,
    stack,
    hub = $bindable(false),
    create,
  }: {
    primary: string;
    tasks: Pick<TaskWorkspace, 'id' | 'name'>[];
    stack?: string;
    hub?: boolean;
    create: (request: Extract<TaskRequest, { op: 'create' }>) => void;
  } = $props();

  let name = $state('');
  let goalDraft = $state('');
  let basedOn = $state(untrack(() => stack ?? ''));
  let expanded = $state(false);
  let choices = $state.raw<TaskChoice[]>([]);
  let overrides = $state.raw<TaskOverride[]>([]);
  let loading = $state(true);
  let error = $state('');
  let retry = $state(0);
  let customize = $state<HTMLButtonElement>();

  const rootBranch = $derived.by(() => {
    const root = overrides.find((pick) => pick.name === choices[0]?.name);
    return root?.mode === 'worktree' ? root.branch : undefined;
  });
  const bases = $derived<Choice[]>([
    { value: '', label: 'Default branches', hint: 'Use each repository’s default branch' },
    ...tasks.map((task) => ({
      value: task.id,
      label: `Stack on ${task.name}`,
      kind: 'stack' as const,
      hint: 'Start from this task’s committed changes',
    })),
  ]);
  const validBase = $derived(bases.some((item) => item.value === basedOn));
  const canCreate = $derived(name.trim() && validBase && !loading && !error && choices.length > 0);

  $effect(() => {
    const signal = getAbortSignal();
    void retry;
    if (!validBase) {
      error = 'This starting task is no longer available. Choose another starting point.';
      loading = false;
      return;
    }
    loading = true;
    error = '';
    void taskWorkspace({ op: 'choices', primary, ...(basedOn && { basedOn }), ...(rootBranch && { rootBranch }) })
      .then((result) => {
        if (signal.aborted) return;
        const next = result.choices ?? [];
        if (!next.length) throw new Error('No checkouts are available for this workspace.');
        overrides = overrides.filter((pick) => {
          const member = next.find((row) => row.name === pick.name);
          if (!member || member.agent || member.source !== choices.find((row) => row.name === pick.name)?.source) return false;
          return pick.mode === 'shared' ? member !== next[0] : member.inherited !== pick.branch && member.branches.includes(pick.branch);
        });
        choices = next;
        if (next.length > 1) hub = true;
        loading = false;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        error = reason instanceof Error ? reason.message : 'Cannot load starting branches.';
        loading = false;
      });
  });

  const rows = $derived(
    choices
      .map((member, index) => ({
        member,
        root: index === 0,
        override: overrides.find((pick) => pick.name === member.name),
      }))
      .filter((row) => expanded || row.override),
  );

  function checkoutOptions(member: TaskChoice, root: boolean): Choice[] {
    const options: Choice[] = [];
    if (!root) options.push({ value: '', label: 'Shared', kind: 'shared', hint: 'Use the primary checkout' });
    options.push({ value: member.inherited, label: shortRef(member.inherited), inherited: true });
    for (const branch of member.branches) {
      if (branch !== member.inherited) options.push({ value: branch, label: branch });
    }
    return options;
  }

  function choose(member: TaskChoice, ref: string) {
    const remaining = overrides.filter((pick) => pick.name !== member.name);
    if (ref !== member.inherited) {
      remaining.push(ref ? { name: member.name, mode: 'worktree', branch: ref } : { name: member.name, mode: 'shared' });
    } else if (!expanded) {
      void tick().then(() => customize?.focus({ preventScroll: true }));
    }
    overrides = remaining;
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    const goal = goalDraft.trim();
    if (canCreate) create({ op: 'create', primary, name: name.trim(), ...(goal && { goal }), ...(basedOn && { basedOn }), overrides });
  }
</script>

<form onsubmit={submit}>
  <div class="fields">
    <label>Task name<input name="name" bind:value={name} maxlength={160} required placeholder="e.g. Saved searches" /></label>
    <div>
      <span>Start from</span>
      <div class="base"><TaskPicker label="Start from" value={basedOn} choices={bases} onChoose={(id) => (basedOn = id)} /></div>
    </div>
  </div>
  {#if basedOn && validBase}
    <p class="mt-2">Only commits carry over.{hub ? ' Shared repositories start from their default branches.' : ''}</p>
  {/if}
  {#if loading}
    <p class="mt-2" role="status">Loading branches…</p>
  {:else if error}
    <p role="alert" class="mt-2">{error}</p>
    {#if validBase}
      <button type="button" onclick={() => retry++}>Retry</button>
      {#if rootBranch}<button type="button" onclick={() => choose(choices[0], choices[0].inherited)}>Use inherited branch</button>{/if}
    {/if}
  {:else}
    <div class="flex items-baseline justify-between text-[13px] font-medium">
      {#if expanded}<span>{hub ? 'Members' : 'Checkout'}</span>{/if}
      <button type="button" class="customize" bind:this={customize} aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
        {#if expanded}<Check />Done{:else}<ChevronDown />{hub ? 'Customize members' : 'Choose branch'}{/if}
      </button>
    </div>
    {#if rows.length}
      <div class="mb-2.5 border-y">
        {#each rows as { member, root, override } (member.name)}
          <div class="member" class:overridden={override}>
            <div>
              <strong>{member.name}</strong>{#if override}<em>Override</em>{:else if root && hub}<small>Hub root</small>{/if}
              {#if override?.mode === 'shared'}
                {#if member.sharing.length}
                  <details>
                    <summary>{member.sharing.length} conversation{member.sharing.length === 1 ? '' : 's'}</summary>
                    <ul class="mt-[3px] mb-1 list-disc pl-4">
                      {#each member.sharing as conversation, index (index)}
                        <li>{conversation}</li>
                      {/each}
                    </ul>
                  </details>
                {:else}
                  <small>No conversations</small>
                {/if}
              {/if}
            </div>
            {#if member.agent}
              <span class="agent"><WorkspaceNatureIcon workspacePath={member.source} kind="agent" class="size-3.5 shrink-0" />Shared Agent</span>
            {:else}
              <TaskPicker
                checkout
                label="{member.name} checkout"
                value={override?.mode === 'shared' ? '' : (override?.branch ?? member.inherited)}
                choices={checkoutOptions(member, root)}
                onChoose={(ref) => choose(member, ref)}
              />
            {/if}
          </div>
        {/each}
      </div>
    {/if}
    {#if hub && expanded}
      <p>Worktrees are isolated. Shared members use the primary files.</p>
    {:else if hub && !rows.length}
      <p>Each repository gets its own worktree.</p>
    {/if}
  {/if}
  <label class="mt-3 block text-[13px] leading-[18px] font-medium">
    Task goal <span class="text-muted-foreground font-normal">(optional)</span>
    <textarea name="goal" bind:value={goalDraft} maxlength={MAX_TASK_GOAL_LENGTH} rows={3} class="resize-y" placeholder="What should all conversations work toward?"></textarea>
  </label>
  <div class="mt-[18px] flex justify-end max-md:mt-5">
    <button type="submit" disabled={!canCreate}>Create & start conversation <ArrowRight /></button>
  </div>
</form>

<style>
  .fields {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
    gap: 20px;
    align-items: start;
    font-size: 13px;
    font-weight: 500;
    line-height: 18px;
  }
  input,
  textarea {
    display: block;
    width: 100%;
    margin-top: 5px;
    background: color-mix(in srgb, var(--secondary) 35%, var(--background));
    border: 1px solid var(--border);
    border-radius: 5px;
    min-height: 34px;
    padding: 6px 9px;
    font-size: 14px;
    font-weight: 400;
  }
  input:focus-visible,
  textarea:focus-visible {
    outline: none;
    border-color: var(--muted-foreground);
  }
  .base {
    margin-top: 5px;
    border-bottom: 1px solid var(--border);
  }
  button {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-height: 32px;
    padding: 4px 6px;
    font-size: 13px;
    line-height: 20px;
    font-weight: 500;
    border-radius: 5px;
    cursor: pointer;
  }
  button:hover {
    background: color-mix(in srgb, var(--foreground) 8%, transparent);
  }
  button:focus-visible {
    outline: 2px solid var(--primary);
    outline-offset: -2px;
  }
  button :global(svg) {
    width: 14px;
    height: 14px;
  }
  .customize {
    margin: 8px 0 4px -5px;
  }
  .customize[aria-expanded='true'] {
    margin-right: -6px;
  }
  .customize :global(svg),
  input::placeholder,
  textarea::placeholder,
  p,
  small,
  details,
  .agent {
    color: var(--muted-foreground);
  }
  p {
    font-size: 13px;
    line-height: 19px;
  }
  p[role='alert'] {
    color: var(--destructive);
  }
  .member {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(0, 55%);
    gap: 8px;
    align-items: center;
    min-height: 42px;
    padding: 4px 0;
    overflow-wrap: anywhere;
  }
  .member + .member {
    border-top: 1px solid color-mix(in srgb, var(--border) 70%, transparent);
  }
  .overridden {
    --checkout-icon: color-mix(in srgb, var(--status-active) 65%, var(--foreground));
  }
  strong {
    font-size: 14px;
    font-weight: 500;
  }
  em,
  small,
  details {
    font-size: 12px;
  }
  em,
  small {
    margin-left: 8px;
  }
  em {
    color: var(--checkout-icon);
    font-style: normal;
  }
  .agent {
    display: flex;
    align-items: center;
    justify-self: end;
    gap: 5px;
    padding-right: 26px;
    font-size: 13px;
  }
  summary {
    padding: 2px 0;
    cursor: pointer;
  }
  summary:hover {
    color: var(--foreground);
  }
  button[type='submit'] {
    position: relative;
    min-height: 33px;
    padding: 0 12px;
    line-height: 18px;
    border-radius: 6px;
    color: var(--primary-foreground);
    background: var(--primary);
    outline-color: var(--primary-foreground);
  }
  button[type='submit']:hover {
    filter: brightness(1.1);
  }
  button:disabled {
    opacity: 0.48;
    cursor: not-allowed;
  }
  @media (width < 768px) {
    .fields {
      grid-template-columns: minmax(0, 1fr);
      gap: 6px;
    }
    input,
    textarea {
      font-size: 16px;
      min-height: 39px;
      padding: 7px 10px;
    }
    .fields > div {
      display: flex;
      align-items: center;
      gap: 10px;
      border-bottom: 1px solid var(--border);
    }
    .base {
      flex: 1;
      min-width: 0;
      margin: 0;
      border: none;
    }
    .customize {
      min-height: 44px;
      margin: 1px 0 1px -6px;
    }
    .member {
      grid-template-columns: minmax(0, 1fr) minmax(0, 58%);
      min-height: 46px;
      padding: 1px 0;
      gap: 4px;
    }
    em,
    small {
      display: block;
      line-height: 16px;
      margin: 0;
    }
    summary {
      padding: 12px 0;
      min-height: 44px;
    }
    .member:has(details) {
      padding-top: 6px;
    }
    .agent {
      padding-right: 20px;
    }
    button[type='submit'] {
      min-height: 35px;
    }
    button[type='submit']::after {
      content: '';
      position: absolute;
      inset: -5px 0;
    }
  }
  @media (width <= 380px) {
    .member {
      grid-template-columns: minmax(0, 1fr) minmax(0, 63%);
    }
  }
</style>
