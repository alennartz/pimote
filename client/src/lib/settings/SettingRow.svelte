<script lang="ts">
  import Braces from '@lucide/svelte/icons/braces';
  import Plus from '@lucide/svelte/icons/plus';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import X from '@lucide/svelte/icons/x';
  import { tick } from 'svelte';
  import { Button } from '#lib/components/ui/button/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import type { SettingsModel } from '#lib/stores/global-settings.svelte.js';
  import Choice from './Choice.svelte';
  import ModelInput from './ModelInput.svelte';
  import type { ResolvedTheme } from '@pimote/shared';
  import Check from '@lucide/svelte/icons/check';
  import ThemePreview from './ThemePreview.svelte';
  import type { Setting, SettingValue } from './document.js';

  let {
    setting,
    themes,
    models,
    provider,
    edit,
    showJson,
  }: {
    setting: Setting;
    themes: ResolvedTheme[];
    models: SettingsModel[];
    provider?: string;
    edit: (key: string, value: SettingValue, provider?: string) => void;
    showJson: () => void;
  } = $props();

  const { field, value, unsupported, error } = $derived(setting);
  const entries = $derived(Array.isArray(value) ? value : []);
  const wide = $derived(!unsupported && (field.type === 'paragraph' || field.type === 'list' || field.type === 'theme'));
  const id = $props.id();
  let inputs = $state<HTMLDivElement>();

  function change(next: SettingValue, selectedProvider?: string) {
    edit(field.key, next === '' ? undefined : next, selectedProvider);
  }

  async function addEntry() {
    change([...entries, '']);
    await tick();
    inputs?.querySelector<HTMLInputElement>('div:last-child input')?.focus();
  }
</script>

<div class="row" class:wide class:compact={field.type === 'switch' || field.type === 'number'}>
  <div class="min-w-0">
    <div class="flex flex-wrap items-center gap-1.5">
      <span class="font-medium" title={field.key}>{field.label}</span>
      {#if field.restart}<span class="bg-muted text-muted-foreground rounded-md px-1.5 py-0.5 text-[0.675rem] font-medium">Restart</span>{/if}
      {#if value !== undefined && field.key !== 'roots'}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          class="text-muted-foreground hover:text-foreground -my-1 max-md:size-8"
          aria-label={`Reset ${field.label} to default`}
          title="Reset to default"
          onclick={() => change(undefined)}
        >
          <RotateCcw class="size-3.5" />
        </Button>
      {/if}
    </div>
    <p class="hint" {id}>{field.hint}</p>
    {#if error}<p class="text-destructive mt-1 text-xs">{error}</p>{/if}
  </div>
  <div class="control min-w-0">
    {#if unsupported}
      <Button variant="outline" onclick={showJson}><Braces />Edit in JSON</Button>
    {:else if field.type === 'switch'}
      {@const checked = typeof value === 'boolean' ? value : field.fallback}
      <button type="button" role="switch" aria-checked={checked} aria-label={field.label} aria-describedby={id} class="switch" onclick={() => change(!checked)}>
        <span></span>
      </button>
    {:else if field.type === 'choice'}
      <Choice label={field.label} value={value === undefined || Array.isArray(value) ? field.fallback : value} options={field.options} {change} />
    {:else if field.type === 'theme'}
      {@const selected = typeof value === 'string' ? value : 'pimote/dark'}
      {#if themes.length}
        <div class="theme-grid" role="group" aria-label={field.label}>
          {#each themes as theme (theme.id)}
            <button
              type="button"
              aria-pressed={selected === theme.id}
              aria-label={theme.name}
              class="border-border bg-card hover:bg-surface-hover aria-pressed:border-ring aria-pressed:ring-ring flex min-w-0 cursor-pointer flex-col rounded-xl border p-1.5 text-left aria-pressed:ring-1"
              onclick={() => change(theme.id)}
            >
              <ThemePreview {theme} />
              <span class="flex min-h-9 w-full items-center justify-between gap-1 px-1 pt-1 text-xs font-medium">
                <span class="min-w-0 break-words">{theme.name}</span>
                {#if selected === theme.id}<Check class="size-4 shrink-0" />{/if}
              </span>
            </button>
          {/each}
          {#if !themes.some((theme) => theme.id === selected)}
            <span class="text-muted-foreground col-span-full text-xs break-words">Unavailable theme: {selected}</span>
          {/if}
        </div>
      {:else}
        <Choice
          label={field.label}
          value={selected}
          options={[
            { value: 'pimote/dark', label: 'Pimote Dark' },
            { value: 'pimote/light', label: 'Pimote Light' },
          ]}
          {change}
        />
      {/if}
    {:else if field.type === 'number'}
      <div class="number-input relative w-fit max-w-full">
        <Input
          type="number"
          min={field.min}
          max={field.max}
          step="1"
          aria-invalid={!!error}
          inputmode="numeric"
          aria-label={field.label}
          aria-describedby={id}
          placeholder={field.placeholder}
          value={typeof value === 'number' ? value : undefined}
          class="bg-background h-9 max-w-full tabular-nums max-md:h-11 {field.unit === 'ms' ? 'w-40 pr-9' : field.unit ? 'w-40 pr-14' : 'w-28'}"
          oninput={(event) => {
            const n = event.currentTarget.valueAsNumber;
            change(Number.isFinite(n) ? n : undefined);
          }}
        />
        {#if field.unit}<span class="text-muted-foreground pointer-events-none absolute inset-y-0 right-3 flex items-center text-xs">{field.unit}</span>{/if}
      </div>
    {:else if field.type === 'model' || field.type === 'provider' || field.type === 'modelRef'}
      <ModelInput type={field.type} label={field.label} placeholder={field.placeholder} value={String(value ?? '')} {models} {provider} {change} />
    {:else if field.type === 'paragraph'}
      <textarea
        aria-label={field.label}
        aria-describedby={id}
        placeholder={field.placeholder}
        rows="4"
        class="border-input bg-background focus-visible:ring-ring w-full resize-y rounded-lg border px-3 py-2 text-sm leading-relaxed outline-none focus-visible:ring-2 max-md:text-base"
        value={String(value ?? '')}
        oninput={(event) => change(event.currentTarget.value)}></textarea>
    {:else if field.type === 'list'}
      <div class="grid w-full min-w-0 gap-1.5">
        <div bind:this={inputs} class="grid min-w-0 gap-1.5 empty:hidden">
          {#each entries as entry, i (i)}
            <div class="flex min-w-0 items-center gap-1">
              <Input
                aria-label={`${field.label} ${i + 1}`}
                aria-invalid={!entry.trim()}
                value={entry}
                placeholder={field.placeholder}
                class="bg-background h-9 font-mono max-md:h-11 md:text-[0.8rem]"
                autocomplete="off"
                spellcheck={false}
                oninput={(event) => change(entries.with(i, event.currentTarget.value))}
              />
              <Button
                size="icon"
                class="text-muted-foreground max-md:size-11"
                variant="ghost"
                aria-label={`Remove ${field.item} ${i + 1}`}
                disabled={field.key === 'roots' && entries.length === 1}
                onclick={() => change(entries.toSpliced(i, 1))}
              >
                <X />
              </Button>
            </div>
          {/each}
        </div>
        <Button variant="ghost" class="text-primary -ml-2 w-fit max-md:min-h-11" size="sm" onclick={addEntry}><Plus />Add {field.item}</Button>
      </div>
    {:else}
      <Input
        aria-label={field.label}
        aria-describedby={id}
        placeholder={field.placeholder}
        list={field.key === 'theme' ? id + '-themes' : undefined}
        class="bg-background h-9 max-md:h-11"
        autocomplete="off"
        spellcheck={false}
        value={String(value ?? '')}
        oninput={(event) => change(event.currentTarget.value)}
      />
      {#if field.key === 'theme'}
        <datalist id={id + '-themes'}>
          <option value="system"></option>
          <option value="dark"></option>
          <option value="light"></option>
        </datalist>
      {/if}
    {/if}
  </div>
</div>

<style>
  .row {
    display: grid;
    align-items: center;
    grid-template-columns: minmax(0, 1fr) clamp(13rem, 39%, 20rem);
    gap: 10px 24px;
    padding: 16px 0;
    font-size: 0.875rem;
  }
  .theme-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 8.5rem), 1fr));
    gap: 10px;
    width: 100%;
  }
  .wide {
    grid-template-columns: minmax(0, 1fr);
  }
  .hint {
    margin-top: 3px;
    color: var(--settings-quiet);
    font-size: 0.79rem;
    line-height: 1.45;
  }
  .control {
    display: flex;
    align-items: center;
    justify-content: flex-end;
  }
  .number-input :global(input::-webkit-inner-spin-button) {
    appearance: none;
  }
  .number-input :global(input) {
    appearance: textfield;
  }
  .switch {
    display: grid;
    place-items: center;
    min-width: 44px;
    min-height: 44px;
    margin: -4px;
    cursor: pointer;
    border-radius: 10px;
  }
  .switch:focus-visible {
    outline: 2px solid var(--ring);
  }
  .switch span {
    display: block;
    width: 36px;
    padding: 3px;
    border-radius: 99px;
    background: color-mix(in oklab, var(--muted-foreground) 55%, var(--card));
    transition: background 140ms;
  }
  .switch span::before {
    content: '';
    display: block;
    width: 14px;
    height: 14px;
    border-radius: 50%;
    background: var(--background);
    transition: transform 140ms;
  }
  .switch[aria-checked='true'] span {
    background: var(--primary);
  }
  .switch[aria-checked='true'] span::before {
    transform: translateX(16px);
    background: var(--primary-foreground);
  }
  @container (width < 560px) {
    .row {
      grid-template-columns: minmax(0, 1fr);
      gap: 9px;
    }
    .compact {
      grid-template-columns: minmax(0, 1fr) minmax(0, auto);
    }
    .compact .control {
      max-width: 9.5rem;
    }
  }
  @container (width < 340px) {
    .compact:has(.number-input) {
      grid-template-columns: minmax(0, 1fr);
    }
    .compact:has(.number-input) .control,
    .number-input {
      width: 100%;
      max-width: none;
    }
    .number-input :global(input) {
      width: 100%;
    }
  }
</style>
