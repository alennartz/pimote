<script lang="ts">
  import { SvelteMap } from 'svelte/reactivity';
  import type { TaskCheckout, TaskChoice, TaskRequest, TaskWorkspace } from '@pimote/shared';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { taskWorkspace } from '#lib/task-workspaces.js';
  import TaskPicker, { shortRef, type Choice } from './TaskPicker.svelte';

  let {
    task,
    member,
    submit,
    cancel,
  }: {
    task: TaskWorkspace;
    member?: string;
    submit: (request: Extract<TaskRequest, { op: 'isolate' | 'restore' }>) => void;
    cancel: () => void;
  } = $props();

  const refs = $derived(
    taskWorkspace({ op: 'choices', primary: task.primary })
      .then(({ choices }) => choices ?? [])
      .catch(() => []),
  );
  let branch = $state('');
  const picks = new SvelteMap<string, string>();
  const custom = new SvelteMap<string, string>();
  const replacements = $derived(Object.fromEntries([...picks].map(([name, value]) => [name, value === 'custom' ? (custom.get(name)?.trim() ?? '') : value.slice(4)])));

  function alternatives(row: TaskCheckout, choices: TaskChoice[]): Choice[] {
    const options: Choice[] = [{ value: '', label: `Final commit · ${shortRef(row.finalCommit ?? 'unknown')}` }];
    if (row.landedCommit && row.landedCommit !== row.finalCommit) {
      options.push({ value: `oid:${row.landedCommit}`, label: `Landed commit · ${shortRef(row.landedCommit)}` });
    }
    const current = choices.find((choice) => choice.source === row.source);
    for (const ref of current?.branches ?? []) options.push({ value: `ref:${ref}`, label: `Current ${ref}` });
    options.push({ value: 'custom', label: 'Other branch or commit…' });
    return options;
  }
</script>

{#if member}
  <h2 class="text-2xl font-semibold tracking-tight">Create worktree for {member}</h2>
  <p class="bg-primary/10 my-4 rounded-xl p-4 text-base">Only this task will switch to a dedicated worktree. Edits in the shared checkout stay there.</p>
{:else}
  <h2 class="text-2xl font-semibold tracking-tight">Restore workspace</h2>
  <p class="bg-primary/10 my-4 rounded-xl p-4 text-base">
    Recreate {task.name} at its saved commits. If a commit is unavailable, choose a replacement. Shared members use today’s primary files.
  </p>
{/if}

{#await refs}
  <p class="text-muted-foreground" role="status">Loading branches…</p>
{:then choices}
  {#if member}
    {@const repo = choices.find((choice) => choice.source === task.checkouts.find((row) => row.name === member)?.source)}
    {@const start = branch || repo?.defaultBranch || ''}
    <div class="mb-2 font-semibold">Starting branch</div>
    {#if repo?.branches.length}
      <TaskPicker label="Starting branch" value={start} choices={repo.branches.map((value) => ({ value, label: value }))} onChoose={(value) => (branch = value)} />
    {:else}
      <Input class="h-11" aria-label="Starting branch" bind:value={branch} placeholder="Branch name" />
    {/if}
    <div class="mt-5 flex flex-wrap justify-end gap-2">
      <Button variant="ghost" class="h-11" onclick={cancel}>Cancel</Button>
      <Button class="h-11" disabled={!start.trim()} onclick={() => submit({ op: 'isolate', id: task.id, name: member, branch: start.trim() })}>Create worktree</Button>
    </div>
  {:else}
    <div class="divide-y rounded-xl border">
      {#each task.checkouts as row (row.name)}
        {@const choice = picks.get(row.name) ?? ''}
        <div class="p-4">
          <strong class="font-semibold">{row.name}</strong>
          {#if row.mode === 'worktree'}
            <div class="mt-2">
              <TaskPicker
                label="{row.name} replacement"
                value={choice}
                choices={alternatives(row, choices)}
                onChoose={(value) => (value ? picks.set(row.name, value) : picks.delete(row.name))}
              />
            </div>
            {#if choice === 'custom'}
              <Input
                class="mt-2 h-11"
                aria-label="Branch or commit for {row.name}"
                placeholder="Branch name or full commit ID"
                value={custom.get(row.name) ?? ''}
                oninput={(event) => custom.set(row.name, event.currentTarget.value)}
              />
            {/if}
          {:else}
            <span class="text-muted-foreground"> · Shared</span>
          {/if}
        </div>
      {/each}
    </div>
    <div class="mt-5 flex flex-wrap justify-end gap-2">
      <Button variant="ghost" class="h-11" onclick={cancel}>Cancel</Button>
      <Button class="h-11" disabled={Object.values(replacements).some((value) => !value)} onclick={() => submit({ op: 'restore', id: task.id, replacements })}>
        Restore workspace
      </Button>
    </div>
  {/if}
{/await}
