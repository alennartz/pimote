<script lang="ts">
  import Check from '@lucide/svelte/icons/check';
  import Plus from '@lucide/svelte/icons/plus';
  import '../visual-tiles.css';
  import Repeat from '@lucide/svelte/icons/repeat';
  import X from '@lucide/svelte/icons/x';
  import Reorder from './Reorder.svelte';
  import type { Answer, Control, Row } from './types.js';

  type Choices = Extract<Control, { kind: 'pick' | 'order' | 'group' }>;
  let { control, onchange }: { control: Choices; onchange: (value: Answer) => void } = $props();
  const id = $props.id();
  let preferredStyle = $state<Choices['style']>();
  const style = $derived(preferredStyle ?? control.style);
  const cards = $derived(control.kind === 'pick' && style === 'cards');
  const alternate = $derived(cards ? 'checklist' : 'cards');
  const ids = $derived(control.value.ids ?? []);
  const added = $derived(control.value.added ?? []);
  const single = $derived(control.kind === 'pick' && control.max === 1);
  const atLimit = $derived(control.kind === 'pick' && !single && ids.length >= control.max);
  const canAdd = $derived(control.custom && control.rows.length + (control.value.removed?.length ?? 0) < 100);
  let draft = $state('');
  const duplicate = $derived(control.rows.some((row) => row.label.toLowerCase() === draft.trim().toLowerCase()));

  function select(item: string, checked: boolean) {
    const next = single ? [item] : checked ? [...ids, item] : ids.filter((key) => key !== item);
    onchange({ ...control.value, ids: next });
  }

  function assign(item: string, group: string) {
    const groups = { ...control.value.groups, [item]: group };
    if (!group) delete groups[item];
    onchange({ ...control.value, groups });
  }

  function add(event: SubmitEvent) {
    event.preventDefault();
    const label = draft.trim();
    if (!label || duplicate || atLimit || !canAdd) return;
    const row: Row = { id: `added-${crypto.getRandomValues(new Uint32Array(3)).join('-')}`, label };
    if (control.estimate) row[control.estimate] = null;
    onchange({ ...control.value, ids: single ? [row.id] : [...ids, row.id], added: [...added, row] });
    draft = '';
  }

  function estimate(item: string, field: string, input: HTMLInputElement) {
    const value = input.value !== '' && input.validity.valid ? input.valueAsNumber : null;
    onchange({ ...control.value, added: added.map((row) => (row.id === item ? { ...row, [field]: value } : row)) });
  }

  function remove(item: string) {
    const next = { ...control.value, ids: ids.filter((key) => key !== item) };
    if (added.some((row) => row.id === item)) next.added = added.filter((row) => row.id !== item);
    else next.removed = [...(control.value.removed ?? []), item];
    if (next.groups) {
      next.groups = { ...next.groups };
      delete next.groups[item];
    }
    onchange(next);
  }
</script>

{#snippet entry(row: Row)}
  {@const mine = added.some((item) => item.id === row.id)}
  {@const checked = ids.includes(row.id)}
  {@const field = control.estimate}
  {#snippet description()}
    <span class="min-w-0 flex-[1_1_6rem] {cards ? '' : 'py-1.5'}">
      <span class:card-title={cards}>{row.label}</span>
      {#if mine}<span class="inline-block rounded bg-(--link)/10 px-1.5 py-0.5 text-xs text-(--link)">Yours</span>{/if}
      {#if row.detail}<span class="text-muted-foreground mt-1 block text-xs font-normal">{row.detail}</span>{/if}
    </span>
  {/snippet}
  <div class="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 self-stretch">
    {#if control.kind === 'pick'}
      <label class="flex min-w-0 flex-[1_1_6rem] cursor-pointer items-center gap-2 self-stretch has-disabled:cursor-default has-disabled:opacity-60" class:min-h-10={!cards}>
        <input
          type={single ? 'radio' : 'checkbox'}
          name={single ? id : undefined}
          {checked}
          disabled={atLimit && !checked}
          class={cards ? 'sr-only' : 'size-4 shrink-0 cursor-[inherit] accent-(--link)'}
          onchange={(event) => select(row.id, event.currentTarget.checked)}
        />
        {@render description()}
        {#if cards}
          <span class="mark" class:single aria-hidden="true">
            {#if checked}<Check size={12} strokeWidth={3} />{/if}
          </span>
        {/if}
      </label>
    {:else}
      {@render description()}
    {/if}
    {#if field}
      <span class="text-muted-foreground flex max-w-full items-center gap-1.5 py-1 text-xs tabular-nums">
        {#if mine}
          <input
            type="number"
            min="0"
            max="1000000000"
            step="any"
            inputmode="decimal"
            aria-label="Estimated {field} for {row.label}"
            class="text-foreground invalid:outline-destructive w-20 rounded-md bg-(--surface-subtle) px-2 py-1 text-right text-sm invalid:outline max-md:text-base"
            placeholder="?"
            value={typeof row[field] === 'number' ? row[field] : ''}
            oninput={(event) => estimate(row.id, field, event.currentTarget)}
          />
        {:else}
          {typeof row[field] === 'number' ? row[field] : '?'}
        {/if}
        {field}
      </span>
    {/if}
    {#if control.kind === 'group'}
      <select
        class="my-1 max-w-full cursor-pointer rounded-lg bg-(--surface-subtle) px-2 py-1.5 text-sm hover:bg-(--surface-hover) max-md:text-base"
        aria-label="Group for {row.label}"
        value={control.value.groups?.[row.id] ?? ''}
        onchange={(event) => assign(row.id, event.currentTarget.value)}
      >
        <option value="">Unassigned</option>
        {#each control.groups as group (group)}<option value={group}>{group}</option>{/each}
      </select>
    {/if}
  </div>
  {#if mine || control.kind === 'order'}
    <button
      class="text-muted-foreground hover:bg-accent hover:text-foreground grid h-10 w-8 shrink-0 cursor-pointer place-items-center rounded-md"
      type="button"
      aria-label="Remove {row.label}"
      onclick={() => remove(row.id)}
    >
      <X size={16} aria-hidden="true" />
    </button>
  {/if}
{/snippet}

<fieldset class="min-w-0 [overflow-wrap:anywhere]">
  <legend class="mb-1 w-full font-medium">
    <span class="flex items-center justify-between gap-2">
      <span class="min-w-0">
        {control.title}
        {#if control.kind === 'pick'}
          <span class="text-muted-foreground ms-1 text-xs font-normal tabular-nums">
            {ids.length} selected
            {#if control.min === control.max}
              · choose {control.max}
            {:else if control.min > 0}
              · min {control.min}{/if}
            {#if control.max < control.rows.length && control.min !== control.max}
              · max {control.max}{/if}
          </span>
        {/if}
      </span>
      {#if control.kind === 'pick'}
        <button
          type="button"
          class="text-muted-foreground hover:bg-accent hover:text-foreground -my-1 flex min-h-9 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-2 text-xs font-normal md:min-h-7"
          aria-label="Switch {control.title} to {alternate}"
          title="Switch to {alternate}"
          onclick={() => (preferredStyle = alternate)}
        >
          <Repeat size={14} aria-hidden="true" /><span class="capitalize">{style}</span>
        </button>
      {/if}
    </span>
  </legend>
  {#if !control.rows.length}
    <span class="text-muted-foreground text-sm">No items.</span>
  {:else if control.kind === 'order'}
    <Reorder rows={control.rows} onreorder={(ids) => onchange({ ...control.value, ids })} children={entry} />
  {:else}
    <div class={cards ? 'visual-tiles' : 'checklist'} class:detailed={cards && control.rows.some((row) => row.detail || control.estimate)}>
      {#each control.rows as row (row.id)}
        <div class="choice" class:visual-tile={cards}>{@render entry(row)}</div>
      {/each}
    </div>
    {#if single && control.min === 0 && ids.length}
      <button type="button" class="min-h-9 cursor-pointer text-xs text-(--link) hover:underline" onclick={() => onchange({ ...control.value, ids: [] })}>Clear selection</button>
    {/if}
  {/if}
  {#if canAdd}
    <form class="mt-2 flex gap-2" onsubmit={add}>
      <input
        type="text"
        aria-label="New item"
        placeholder="Add your own…"
        maxlength="200"
        bind:value={draft}
        onkeydown={(event) => {
          if (event.key === 'Escape' && draft) {
            event.preventDefault();
            draft = '';
          }
        }}
        aria-invalid={duplicate}
        class="placeholder:text-muted-foreground min-w-0 flex-1 rounded-lg bg-(--surface-subtle) px-2.5 py-1.5 max-md:text-base"
      />
      <button
        type="submit"
        disabled={!draft.trim() || duplicate || atLimit}
        class="disabled:text-muted-foreground flex cursor-pointer items-center gap-1 rounded-lg px-2 font-medium text-(--link) hover:bg-(--surface-hover) disabled:cursor-default"
      >
        <Plus size={16} aria-hidden="true" />Add
      </button>
    </form>
    {#if duplicate}<span class="text-muted-foreground text-xs" role="status">Already listed.</span>
    {:else if draft.trim() && atLimit}<span class="text-muted-foreground text-xs" role="status">Deselect an item to add another.</span>{/if}
  {/if}
</fieldset>

<style>
  .choice {
    display: flex;
    align-items: center;
    min-width: 0;
  }
  .checklist {
    display: grid;
    gap: 0.125rem;
  }
  .checklist .choice {
    margin-inline: -0.5rem;
    padding-inline: 0.5rem;
    border-radius: 0.5rem;
  }
  .checklist .choice:has(input:checked) {
    background: color-mix(in srgb, var(--link) 8%, transparent);
  }
  @media (hover: hover) {
    .checklist .choice:hover {
      background: var(--surface-hover);
    }
  }
  @media (pointer: fine) {
    .checklist label {
      min-height: 2rem;
    }
  }
  .visual-tiles {
    --tile-width: 10rem;
    margin-top: 0.5rem;
  }
  .visual-tiles.detailed {
    --tile-width: 12rem;
  }
  .visual-tile {
    min-height: 2.75rem;
  }
  .visual-tile label {
    align-items: flex-start;
    margin: -0.75rem;
    padding: 0.75rem;
    border-radius: inherit;
  }
  .visual-tile:has(input:disabled) {
    --tile-strength: 5%;
  }
  .card-title {
    font-size: 1rem;
    line-height: 1.25;
    font-weight: 600;
    letter-spacing: -0.025em;
  }
  .mark {
    display: grid;
    place-items: center;
    width: 1rem;
    height: 1rem;
    flex: none;
    margin-top: 0.15rem;
    border: 1px solid color-mix(in srgb, var(--foreground) 38%, transparent);
    border-radius: 0.3rem;
  }
  .mark.single {
    border-radius: 50%;
  }
  @media (hover: hover) {
    .visual-tile:has(label:hover input:enabled) {
      --tile-strength: 17%;
    }
  }
  .visual-tile:has(input:checked) {
    --tile-strength: 21%;
    box-shadow:
      inset 0 2px var(--tint),
      inset 0 0 0 1px var(--tint);
  }
  input:checked ~ .mark {
    background: var(--primary);
    color: var(--primary-foreground);
    border-color: var(--primary);
  }
  .visual-tile:has(label input:focus-visible) {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }
</style>
