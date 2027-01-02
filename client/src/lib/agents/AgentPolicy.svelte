<script lang="ts">
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import { agentPolicyDefaults, type AgentSettingsModel, type AgentSettingsValues } from '@pimote/shared';
  import { tick } from 'svelte';
  import { chatPricing, editPolicy, modelRef, readPolicy, visiblePolicy, type PolicyField, type PolicyLevel, type PolicyValue } from './agent-policy.js';

  let {
    settings,
    defaults,
    models,
    search,
    overridesOnly,
    level,
    onChange,
  }: {
    settings: AgentSettingsValues;
    defaults: AgentSettingsValues | undefined;
    models: AgentSettingsModel[];
    search: string;
    overridesOnly: boolean;
    level?: PolicyLevel;
    onChange: (next: AgentSettingsValues) => void;
  } = $props();

  const id = $props.id();
  const sections = $derived(visiblePolicy(settings, defaults, search, overridesOnly));
  const pricing = $derived(chatPricing(models, settings.model ?? defaults?.model ?? agentPolicyDefaults.model));
  const origin = $derived(defaults ? 'All Agents' : 'Default');
  const currency = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 4 });
  const tokens = (count: number) => count.toLocaleString('en-US');
  function rate(cost: AgentSettingsModel['cost']) {
    const parts = [`${currency.format(cost.input)} input`, `${currency.format(cost.output)} output`];
    if (pricing?.next && pricing.next.input <= pricing.cost.input && pricing.next.output <= pricing.cost.output) {
      if (pricing.next.cacheRead > pricing.cost.cacheRead) parts.push(`${currency.format(cost.cacheRead)} cache read`);
      if (pricing.next.cacheWrite > pricing.cost.cacheWrite) parts.push(`${currency.format(cost.cacheWrite)} cache write`);
    }
    return `${parts.join(' · ')} per million`;
  }
  const web = [
    { value: 'off', label: 'Off' },
    { value: 'fetch', label: 'Read pages only' },
    { value: 'search', label: 'Read and search' },
  ];
  const classifiers = $derived(models.filter((m) => m.kind === 'classifier').map((m) => ({ value: modelRef(m), label: modelRef(m) })));
  const chats = $derived.by(() => {
    const choices = models.filter((m) => m.kind === 'chat');
    const byName = Map.groupBy(choices, (model) => model.name);
    return choices.flatMap((model) => {
      const ref = modelRef(model);
      const name = byName.get(model.name)!.length > 1 ? `${model.name} (${model.provider})` : model.name;
      if (!model.thinkingLevels.length) return [{ value: ref, label: name }];
      return model.thinkingLevels.map((level) => ({ value: `${ref}:${level}`, label: `${name} · ${level.charAt(0).toUpperCase()}${level.slice(1)}` }));
    });
  });
  const dreams = $derived([{ value: 'memoryModel', label: 'Use memory model' }, ...chats]);

  function choices(key: PolicyField['key']) {
    if (key === 'web') return web;
    if (key === 'decision') return classifiers;
    if (key === 'dreamModel') return dreams;
    return chats;
  }

  function display(field: PolicyField, value: PolicyValue) {
    if (typeof value === 'boolean') return value ? 'On' : 'Off';
    if (typeof value === 'number') return `${tokens(value / (field.scale ?? 1))} ${field.unit ?? ''}`.trim();
    if (value === 'auto') return 'Automatic';
    if (value === 'firstTier') return 'First price tier';
    return choices(field.key).find((choice) => choice.value === value)?.label ?? value;
  }

  function change(field: PolicyField, value?: PolicyValue) {
    onChange(editPolicy(settings, field, value));
  }

  async function resetField(field: PolicyField, inputId: string) {
    change(field);
    await tick();
    document.getElementById(inputId)?.focus();
  }

  async function customize(field: PolicyField, inputId: string) {
    change(field, field.automatic === 'firstTier' ? (pricing?.firstTier ?? NaN) : 4);
    await tick();
    const input = document.getElementById(inputId);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }

  function numberChanged(field: PolicyField, input: HTMLInputElement) {
    let value = input.valueAsNumber;
    if (field.key === 'limit' && Number.isInteger(value)) {
      value = Math.max(1, Math.min(value, pricing?.contextWindow ?? Number.MAX_SAFE_INTEGER));
      input.value = String(value);
    }
    change(field, field.scale ? Math.round(value * field.scale) : value);
  }
</script>

{#each sections as section (section.title)}
  {#if section.fields.length && (!level || section.level === level)}
    <section>
      <h2>{section.title}</h2>
      <div class="group">
        {#each section.fields as field (`${field.group ?? ''}.${field.key}`)}
          {@const inherited = readPolicy(defaults ?? {}, field) ?? readPolicy(agentPolicyDefaults, field)!}
          {@const own = readPolicy(settings, field)}
          {@const value = own ?? inherited}
          {@const inputId = `${id}-${field.group ?? 'model'}-${field.key}`}
          {@const description = `${inputId}-hint`}
          {@const source = `${origin}: ${display(field, inherited)}`}
          {@const budget = field.key === 'limit'}
          {@const cap = budget ? pricing?.contextWindow : undefined}
          <div class="row" class:compact={typeof value === 'boolean'}>
            <div class="min-w-0">
              <label class="font-medium tracking-tight" for={inputId}>{field.title}</label>
              <div id={description} class="text-muted-foreground mt-0.5 text-xs leading-relaxed wrap-anywhere">
                {#if budget && pricing}
                  <p>{pricing.name} · {tokens(pricing.contextWindow)} token window</p>
                  <p>Up to {tokens(pricing.firstTier)} tokens: {rate(pricing.cost)}.</p>
                  {#if pricing.next}
                    <p>Above {tokens(pricing.firstTier)} tokens: {rate(pricing.next)}.</p>
                  {:else}
                    <p>No price increase within the context window.</p>
                  {/if}
                  {#if typeof value === 'number' && value > pricing.contextWindow}
                    <p class="text-(--link)">Using {tokens(pricing.contextWindow)} of {tokens(value)} requested tokens.</p>
                  {/if}
                {:else if budget}
                  Prices and context window unavailable for this chat model.
                {:else}
                  {field.hint}
                {/if}
              </div>
            </div>
            <div class="min-w-0">
              <div class="flex items-center justify-end gap-1.5">
                {#if typeof value === 'boolean'}
                  <button
                    id={inputId}
                    type="button"
                    role="switch"
                    class="toggle"
                    aria-label={field.title}
                    aria-checked={value}
                    aria-describedby={description}
                    onclick={() => change(field, !value)}
                  >
                    <span></span>
                  </button>
                {:else if field.automatic || typeof value === 'number'}
                  <div class="grid min-w-0 flex-1 justify-items-end gap-2">
                    {#if field.automatic}
                      {@const automatic = field.automatic}
                      <div class="modes" role="group" aria-label={field.title} aria-describedby={description}>
                        <button
                          type="button"
                          id={value === automatic ? inputId : undefined}
                          aria-label={display(field, automatic)}
                          aria-pressed={value === automatic}
                          onclick={() => value !== automatic && change(field, automatic)}
                        >
                          {display(field, automatic)}
                        </button>
                        <button type="button" aria-pressed={value !== automatic} onclick={() => value === automatic && customize(field, inputId)}>Custom</button>
                      </div>
                      {#if budget && value === automatic && pricing}
                        <output class="text-(--link) tabular-nums">{tokens(pricing.firstTier)} tokens</output>
                      {/if}
                    {/if}
                    {#if typeof value === 'number'}
                      {@const fractional = field.scale || field.key === 'dreamIdleMinutes'}
                      {@const scale = field.scale ?? 1}
                      <div class="number" class:wide={!!field.automatic}>
                        <input
                          id={inputId}
                          type="number"
                          inputmode={fractional ? 'decimal' : 'numeric'}
                          aria-describedby={field.unit ? `${description} ${inputId}-unit` : description}
                          min={field.key === 'dreamIdleMinutes' ? 0 : (field.min ?? 1) / scale}
                          max={(cap ?? field.max ?? Number.MAX_SAFE_INTEGER) / scale}
                          step={fractional ? 'any' : 1}
                          required
                          value={Number.isFinite(value) ? Math.min(value, cap ?? Infinity) / scale : ''}
                          oninput={(event) => numberChanged(field, event.currentTarget)}
                        />
                        {#if field.unit}<span id="{inputId}-unit">{field.unit}</span>{/if}
                      </div>
                    {/if}
                  </div>
                {:else}
                  {@const options = choices(field.key)}
                  <select id={inputId} {value} aria-describedby={description} title={value} onchange={(event) => change(field, event.currentTarget.value)}>
                    {#if !options.some((option) => option.value === value)}
                      <option {value}>{value}</option>
                    {/if}
                    {#each options as option (option.value)}
                      <option value={option.value} title={option.value}>{option.label}</option>
                    {/each}
                  </select>
                {/if}
                {#if own !== undefined}
                  {@const reset = `Reset ${field.title} to ${source}`}
                  <button type="button" title={reset} aria-label={reset} class="reset" onclick={() => resetField(field, inputId)}><RotateCcw size={16} /></button>
                {/if}
              </div>
              {#if own !== undefined || defaults}
                <p class="text-muted-foreground mt-1 text-right text-xs wrap-anywhere" class:changed={own !== undefined}>{own !== undefined ? source : 'Inherited'}</p>
              {/if}
            </div>
          </div>
        {/each}
      </div>
    </section>
  {/if}
{/each}

<style>
  .row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 42%;
    gap: 1rem;
    align-items: center;
    padding-block: 0.9375rem;
    font-size: 0.875rem;
  }
  .row + .row {
    border-top: 1px solid var(--border);
  }
  button,
  select {
    cursor: pointer;
  }
  button:focus-visible,
  select:focus-visible,
  .number:focus-within {
    outline: 2px solid var(--ring);
    outline-offset: 2px;
  }
  select,
  .number,
  .modes {
    min-width: 0;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 0.5rem;
    font-size: 0.8125rem;
  }
  select,
  .number {
    width: 100%;
    min-height: 2.25rem;
    padding-inline: 0.5rem;
  }
  .number {
    display: flex;
    align-items: center;
    gap: 0.375rem;
    width: fit-content;
    max-width: 100%;
    color: var(--muted-foreground);
  }
  .number:has(input:invalid) {
    border-color: var(--destructive);
  }
  .number input {
    color: var(--foreground);
    min-width: 0;
    width: 5.5rem;
    flex: 1;
    text-align: right;
    outline: none;
  }
  .number.wide,
  .modes {
    width: 100%;
    max-width: 13.5rem;
  }
  .modes {
    display: flex;
    padding: 3px;
    font-size: 0.78rem;
  }
  .modes button {
    flex: auto;
    font-weight: 500;
    padding: 0.375rem;
    border-radius: 0.375rem;
  }
  .modes button[aria-pressed='true'],
  .modes button:hover,
  .reset:hover {
    background: color-mix(in srgb, var(--link) 11%, transparent);
    color: var(--link);
  }
  .changed,
  .reset {
    color: var(--link);
  }
  .reset,
  .toggle {
    display: grid;
    place-items: center;
    flex: none;
    width: 2.25rem;
    height: 2.25rem;
    border-radius: 0.5rem;
    margin-inline-end: -0.5rem;
  }
  .toggle {
    width: 2.75rem;
    margin-inline-end: -0.25rem;
  }
  .toggle span {
    display: flex;
    width: 2.25rem;
    border-radius: 2rem;
    padding: 3px;
    background: color-mix(in srgb, var(--muted-foreground) 65%, transparent);
  }
  .toggle span::before {
    content: '';
    width: 0.9375rem;
    height: 0.9375rem;
    background: var(--background);
    border-radius: 50%;
  }
  .toggle[aria-checked='true'] span {
    background: var(--link);
    justify-content: end;
  }
  @container (width < 32rem) {
    .row {
      grid-template-columns: minmax(0, 1fr);
      gap: 0.625rem;
    }
    .compact {
      grid-template-columns: minmax(0, 1fr) auto;
    }
    .compact p {
      max-width: 7.25rem;
    }
    select,
    .number,
    .number.wide,
    .modes {
      width: 100%;
      max-width: none;
    }
    select,
    .number,
    .reset,
    .toggle {
      min-height: 2.75rem;
      font-size: 1rem;
    }
    .reset {
      width: 2.75rem;
    }
    .number input {
      text-align: left;
    }
    .modes button {
      min-height: 2.25rem;
    }
  }
</style>
