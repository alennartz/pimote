<script lang="ts">
  import { getAbortSignal, untrack } from 'svelte';
  import type { TaskChoice, TaskOverride, TaskRequest, TaskWorkspace } from '@pimote/shared';
  import ArrowRight from '@lucide/svelte/icons/arrow-right';
  import Check from '@lucide/svelte/icons/check';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import User from '@lucide/svelte/icons/user';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskPicker, { shortRef, type Choice } from './TaskPicker.svelte';

  let {
    primary,
    tasks,
    stack,
    create,
  }: {
    primary: string;
    tasks: Pick<TaskWorkspace, 'id' | 'name'>[];
    stack?: string;
    create: (request: Extract<TaskRequest, { op: 'create' }>) => void;
  } = $props();

  let name = $state('');
  let basedOn = $state(untrack(() => stack ?? ''));
  let expanded = $state(false);
  let choices = $state.raw<TaskChoice[]>([]);
  let overrides = $state.raw<TaskOverride[]>([]);
  let loading = $state(true);
  let error = $state('');
  let retry = $state(0);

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

  $effect(() => {
    const signal = getAbortSignal();
    void retry;
    loading = true;
    error = '';
    void taskWorkspace({ op: 'choices', primary, ...(basedOn && { basedOn }), ...(rootBranch && { rootBranch }) })
      .then((result) => {
        if (signal.aborted) return;
        const next = result.choices ?? [];
        overrides = overrides.filter((pick) => {
          const member = next.find((row) => row.name === pick.name);
          if (!member || member.persona || member.source !== choices.find((row) => row.name === pick.name)?.source) return false;
          return pick.mode === 'shared' ? member !== next[0] : member.inherited !== pick.branch && member.branches.includes(pick.branch);
        });
        choices = next;
        loading = false;
      })
      .catch((reason: unknown) => {
        if (signal.aborted) return;
        error = reason instanceof Error ? reason.message : 'Cannot load starting branches.';
        loading = false;
      });
  });

  const hub = $derived(choices.length > 1);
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
    options.push({ value: member.inherited, label: shortRef(member.inherited), heading: 'Worktree from', inherited: true });
    for (const branch of member.branches) {
      if (branch !== member.inherited) options.push({ value: branch, label: branch });
    }
    return options;
  }

  function choose(member: TaskChoice, ref: string) {
    const remaining = overrides.filter((pick) => pick.name !== member.name);
    if (ref !== member.inherited) {
      remaining.push(ref ? { name: member.name, mode: 'worktree', branch: ref } : { name: member.name, mode: 'shared' });
    }
    overrides = remaining;
  }
</script>

<h2 class="mb-5 text-2xl font-semibold tracking-tight md:text-3xl">New task</h2>
<label for="task-name" class="mb-1.5 block font-semibold">Task name</label>
<Input id="task-name" class="h-11 md:text-base" bind:value={name} maxlength={160} placeholder="e.g. Saved searches" />
<div class="mt-4 mb-1.5 font-semibold">Start from</div>
<TaskPicker label="Start from" value={basedOn} choices={bases} onChoose={(id) => (basedOn = id)} />
{#if basedOn}
  <p class="text-muted-foreground mt-2">
    Only committed changes carry over.{#if hub}
      Repositories shared in the other task use their default branches.{/if}
  </p>
{/if}
{#if loading}
  <p class="text-muted-foreground my-3" role="status">Loading branches…</p>
{:else if error}
  <p role="alert" class="text-destructive my-3">{error}</p>
  <Button variant="outline" onclick={() => retry++}>Retry</Button>
  {#if rootBranch}<Button variant="ghost" onclick={() => choose(choices[0], choices[0].inherited)}>Use inherited branch</Button>{/if}
{:else}
  <Button variant="ghost" class="text-primary my-1 h-11" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
    {#if expanded}<Check />Done{:else}<ChevronDown />{hub ? 'Customize members' : 'Choose branch'}{/if}
  </Button>
  {#if rows.length}
    <div class="mb-3 divide-y overflow-hidden rounded-xl border">
      {#each rows as { member, root, override } (member.name)}
        <div class="flex items-center gap-2 p-3 md:p-4 {expanded && override ? 'bg-primary/10 shadow-[inset_3px_0_var(--primary)]' : ''}">
          <div class="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <strong class="text-base font-semibold">{member.name}</strong>
            {#if expanded && override}
              <div><span class="text-primary bg-primary/10 mt-0.5 inline-block rounded-md px-1.5 py-0.5 text-xs font-semibold">Override</span></div>
            {:else if root && hub}
              <div class="text-muted-foreground">Hub root</div>
            {/if}
            {#if override?.mode === 'shared'}
              {#if member.sharing.length}
                <details class="text-muted-foreground">
                  <summary class="hover:text-foreground cursor-pointer max-md:py-3">{member.sharing.length} session{member.sharing.length === 1 ? '' : 's'}</summary>
                  <ul class="list-disc space-y-1 pl-4">
                    {#each member.sharing as session, index (index)}
                      <li>{session}</li>
                    {/each}
                  </ul>
                </details>
              {:else}
                <div class="text-muted-foreground">No sessions</div>
              {/if}
            {/if}
          </div>
          {#if member.persona}
            <span class="text-muted-foreground flex items-center gap-1"><User class="size-4" />Shared persona</span>
          {:else}
            <div class="w-[57%]">
              <TaskPicker
                checkout
                label="{member.name} checkout"
                value={override?.mode === 'shared' ? '' : (override?.branch ?? member.inherited)}
                choices={checkoutOptions(member, root)}
                onChoose={(ref) => choose(member, ref)}
              />
            </div>
          {/if}
        </div>
      {/each}
    </div>
  {/if}
  {#if hub && expanded}
    <p class="text-muted-foreground">Worktrees start from the selected commit or branch. Shared members use the primary files. Personas stay shared.</p>
  {:else if hub && !rows.length}
    <p class="text-muted-foreground">Each repository gets its own worktree.</p>
  {/if}
{/if}
<Button
  class="mt-5 h-11 w-full"
  disabled={!name.trim() || loading || !!error || !choices.length}
  onclick={() => create({ op: 'create', primary, name: name.trim(), ...(basedOn && { basedOn }), overrides })}
>
  Create & start session <ArrowRight />
</Button>
