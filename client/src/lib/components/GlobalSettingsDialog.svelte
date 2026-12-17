<script lang="ts">
  import { untrack } from 'svelte';
  import type { BuiltInSettingsTab, GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import UserSettings from '#lib/settings/UserSettings.svelte';
  import { serverCapabilities } from '../stores/server-capabilities.svelte.js';
  import { appsStore } from '../stores/apps-store.svelte.js';
  import { AlertDialog } from 'bits-ui';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import Bot from '@lucide/svelte/icons/bot';
  import BookText from '@lucide/svelte/icons/book-text';
  import Braces from '@lucide/svelte/icons/braces';
  import Check from '@lucide/svelte/icons/check';
  import FileText from '@lucide/svelte/icons/file-text';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import ListFilter from '@lucide/svelte/icons/list-filter';
  import Palette from '@lucide/svelte/icons/palette';
  import Plug from '@lucide/svelte/icons/plug';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Server from '@lucide/svelte/icons/server';
  import UserRound from '@lucide/svelte/icons/user-round';
  import Users from '@lucide/svelte/icons/users';
  import SettingsNavigation, { type Pane, type PaneGroup } from '#lib/settings/SettingsNavigation.svelte';
  import SettingsForm from '#lib/settings/SettingsForm.svelte';
  import SettingsSource from '#lib/settings/SettingsSource.svelte';
  import { readSettings, setSetting, type SettingValue } from '#lib/settings/document.js';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import AppsSection from './AppsSection.svelte';
  import IntegrationsSettings from './IntegrationsSettings.svelte';
  import type { ThemeStore } from '../stores/theme-store.svelte.js';

  let {
    store,
    viewport = 'desktop',
    themeStore = null,
  }: {
    store: GlobalSettingsStore;
    viewport?: 'desktop' | 'mobile';
    themeStore?: ThemeStore | null;
  } = $props();

  let active = $derived(store.files.find((file) => file.path === store.activePath));
  let userTabActive = $derived(store.activeBuiltInTab === 'user');
  let appearanceTabActive = $derived(store.activeBuiltInTab === 'appearance' && themeStore !== null);
  let appsTabActive = $derived(store.activeBuiltInTab === 'apps' && viewport === 'mobile' && serverCapabilities.apps);
  const integrationsTabActive = $derived(store.activeBuiltInTab === 'integrations');
  const readOnlyPane = $derived(appsTabActive || integrationsTabActive);
  let preferences = $state<ReturnType<typeof UserSettings>>();
  const userStatus = $derived(preferences?.status());
  const userDirty = $derived(userStatus?.dirty ?? false);
  let themeSaveError = $state<string | null>(null);
  let savingTheme = $state(false);
  const mobile = $derived(viewport === 'mobile');
  const groups = $derived.by((): PaneGroup[] => {
    const config: Pane[] = [];
    const profile: Pane[] = [{ key: 'user', label: 'User', subtitle: 'Profile and session preferences', icon: UserRound, dirty: userDirty, select: () => selectTab('user') }];
    const extra: Pane[] = [];
    for (const file of store.files) {
      const pane = {
        key: file.path,
        subtitle: file.path,
        dirty: file.dirty,
        select: () => {
          cancelThemePreview();
          void store.select(file.path);
        },
      };
      if (file.kind === 'pimote') config.unshift({ ...pane, label: 'Pimote', icon: Server });
      else if (file.kind === 'pi') config.unshift({ ...pane, label: 'Pi', icon: Bot });
      else if (file.kind === 'instructions') config.push({ ...pane, label: 'Instructions', icon: BookText });
      else extra.push({ ...pane, label: file.label, icon: FileText });
    }
    config.push({ key: 'integrations', label: 'Integrations', subtitle: 'Optional tools on this server', icon: Plug, select: () => selectTab('integrations') });
    if (mobile && serverCapabilities.apps) config.push({ key: 'apps', label: 'Apps', subtitle: 'Web apps on this server', icon: LayoutGrid, select: () => selectTab('apps') });
    if (themeStore)
      profile.push({
        key: 'appearance',
        label: 'Appearance',
        subtitle: 'Interface and code palette',
        icon: Palette,
        dirty: themeStore.isPreviewing,
        select: () => selectTab('appearance'),
      });
    return [
      { label: 'Configuration', panes: config },
      { label: 'Personal', panes: profile },
      { label: 'Other files', panes: extra, secondary: true },
    ];
  });
  const activePane = $derived(groups.flatMap((group) => group.panes).find((pane) => pane.key === (store.activePath ?? store.activeBuiltInTab)));
  const settings = $derived(
    active?.loaded && (active.kind === 'pi' || active.kind === 'pimote') ? readSettings(active.kind, !active.exists && !active.dirty ? '{}' : active.draft) : null,
  );
  const formOpen = $derived(settings && !settings.error && !active?.showJson);
  const validation = $derived(settings?.error ?? (formOpen ? settings?.validation : undefined));
  const error = $derived(appearanceTabActive ? themeSaveError : (active?.error ?? validation ?? store.error));
  const saving = $derived(userTabActive ? userStatus?.saving : appearanceTabActive ? savingTheme : active?.saving);
  const saveDisabled = $derived(
    saving || (appearanceTabActive ? themeStore?.saveDisabled : userTabActive ? !userStatus?.canSave : !active?.loaded || !active.dirty || !!validation),
  );
  let savedPath = $state<string | null>(null);

  function selectTab(tab: BuiltInSettingsTab) {
    if (tab !== 'appearance') cancelThemePreview();
    store.selectBuiltInTab(tab);
  }

  function requestClose() {
    if (!saving) store.close(userDirty);
  }

  function changeView(json: boolean) {
    if (active) active.showJson = json;
  }

  function editSetting(key: string, value: SettingValue, provider?: string) {
    if (!active || !formOpen) return;
    const next = setSetting(active.draft, key, value);
    store.edit(active.path, provider ? setSetting(next, 'defaultProvider', provider) : next);
  }

  async function save() {
    if (saveDisabled || store.discardConfirmation) return;
    if (userTabActive) return preferences?.save();
    if (appearanceTabActive) return saveTheme();
    const file = active;
    if (file && (await store.save(file.path))) savedPath = file.path;
  }

  $effect(() => {
    if (!store.open || active?.dirty || active?.path !== savedPath) savedPath = null;
  });

  $effect(() => {
    if (!store.open) cancelThemePreview();
  });

  $effect(() => {
    if ((store.activeBuiltInTab === 'appearance' && !appearanceTabActive) || (store.activeBuiltInTab === 'apps' && !appsTabActive)) {
      void untrack(() => store.select(null));
    }
  });

  $effect(() => {
    if (appsTabActive) void untrack(() => appsStore.ensureLoaded());
  });

  function cancelThemePreview(): void {
    themeStore?.cancel();
    themeSaveError = null;
  }

  async function saveTheme(): Promise<void> {
    if (!themeStore) return;
    themeSaveError = null;
    savingTheme = true;
    try {
      await themeStore.save();
    } catch (error) {
      themeSaveError = error instanceof Error ? error.message : String(error);
    } finally {
      savingTheme = false;
    }
  }
</script>

{#snippet modePicker()}
  <div role="group" aria-label="Edit mode" class="mode-picker">
    <button type="button" aria-pressed={!!formOpen} disabled={!!settings?.error} onclick={() => changeView(false)}>
      <ListFilter class="size-3.5" />Form
    </button>
    <button type="button" aria-pressed={!formOpen} onclick={() => changeView(true)}>
      <Braces class="size-3.5" />JSON
    </button>
  </div>
{/snippet}

{#snippet saveButton()}
  {#if !readOnlyPane}
    <Button class="min-w-[4.5rem] max-md:min-h-11 md:h-9" disabled={saveDisabled} onclick={save}>
      {saving ? 'Saving…' : appearanceTabActive ? 'Save theme' : 'Save'}
    </Button>
  {/if}
{/snippet}

{#snippet status()}
  {#if error}
    <p role="alert" class="text-destructive min-w-0 text-xs break-words">{error}</p>
  {:else if active?.loaded && !active.exists}
    <p role="status" class="text-muted-foreground text-xs">New file. It will be created on save.</p>
  {:else if activePane?.dirty}
    <span class="text-muted-foreground flex min-w-0 items-center gap-2 text-xs" role="status">
      <span class="bg-status-reconnecting size-1.5 shrink-0 rounded-full"></span>Unsaved changes
    </span>
  {:else if active && savedPath === active.path}
    <span role="status" class="text-status-connected flex items-center gap-1.5 text-xs"><Check class="size-4" />Saved</span>
  {:else if active?.loaded}
    <span class="text-muted-foreground flex items-center gap-2 text-xs"><Users class="size-4" />Shared across profiles</span>
  {/if}
  {#if active?.dirty}
    <Button size="sm" variant="ghost" disabled={active.saving} class="text-muted-foreground ml-auto max-md:min-h-11 md:ml-1" onclick={() => active && store.revert(active.path)}>
      <RotateCcw /> Revert
    </Button>
  {/if}
{/snippet}

<Dialog.Root
  open={store.open}
  onOpenChange={(open) => {
    if (!open) requestClose();
  }}
>
  <Dialog.Content
    showCloseButton={false}
    class="flex h-dvh max-h-dvh w-screen max-w-none gap-0 overflow-hidden rounded-none p-0 shadow-2xl sm:max-w-none md:h-[min(88dvh,860px)] md:w-[min(94vw,1080px)] md:rounded-2xl"
    onEscapeKeydown={(event) => {
      event.preventDefault();
      requestClose();
    }}
    onInteractOutside={(event) => {
      event.preventDefault();
      requestClose();
    }}
    onkeydown={(event) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void save();
      }
    }}
  >
    <Dialog.Title class="sr-only">Settings</Dialog.Title>
    <Dialog.Description class="sr-only">Save changes to each settings file separately.</Dialog.Description>
    <div class="settings">
      {#if !mobile}
        <SettingsNavigation {groups} current={activePane} {mobile} />
      {/if}
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {#if mobile}
          <header class="mobile-header" class:border-b={!formOpen}>
            <div class="flex min-h-11 items-center justify-between gap-1 px-2">
              <Button variant="ghost" class="min-h-11 px-2" disabled={saving} onclick={requestClose}>Close</Button>
              <SettingsNavigation {groups} current={activePane} {mobile} />
              {@render saveButton()}
            </div>
            {#if active}
              <div class="flex min-h-11 items-center justify-between gap-2 px-(--settings-pad)">
                {#if active.dirty}
                  <Button variant="ghost" disabled={active.saving} class="text-muted-foreground -ml-2 min-h-11" onclick={() => active && store.revert(active.path)}>
                    <RotateCcw /> Revert
                  </Button>
                {:else if savedPath === active.path}
                  <span role="status" class="text-status-connected flex items-center gap-1.5 text-xs"><Check class="size-4" />Saved</span>
                {:else}
                  <span class="path" title={active.path}><bdi dir="ltr">{settings ? active.label : active.path}</bdi></span>
                {/if}
                {#if settings}{@render modePicker()}{/if}
              </div>
            {/if}
            {#if error}
              <p role="alert" class="text-destructive px-(--settings-pad) py-1 text-xs break-words">{error}</p>
            {:else if active?.loaded && !active.exists}
              <p role="status" class="text-muted-foreground px-(--settings-pad) py-1 text-xs">New file. It will be created on save.</p>
            {/if}
          </header>
        {:else}
          <header class="page-header" class:border-b={!formOpen}>
            <div class="min-w-0 flex-1">
              <h2 class="truncate text-xl font-semibold tracking-tight">{activePane?.label ?? 'Settings'}</h2>
              {#if activePane}<div class="text-muted-foreground mt-0.5 truncate text-[0.8rem]" class:path={!!active} title={activePane.subtitle}>
                  <bdi dir="ltr">{activePane.subtitle}</bdi>
                </div>{/if}
            </div>
            {#if settings}{@render modePicker()}{/if}
          </header>
        {/if}

        <UserSettings
          bind:this={preferences}
          active={userTabActive}
          oncomplete={() => {
            if (!store.hasDirtyDrafts()) store.close();
          }}
        />
        {#if appearanceTabActive && themeStore}
          <AppearanceSettings store={themeStore} {viewport} embedded />
        {:else if integrationsTabActive}
          <IntegrationsSettings dirty={store.hasDirtyDrafts() || userDirty} onopen={() => store.close()} />
        {:else if appsTabActive}
          <div class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-6"><AppsSection /></div>
        {:else if active?.loaded}
          {#key active.path}
            {#if settings && formOpen}
              <SettingsForm sections={settings.sections} label={activePane?.label ?? ''} {themeStore} models={store.models} edit={editSetting} showJson={() => changeView(true)} />
            {:else}
              <SettingsSource file={active} {store} {mobile} />
            {/if}
          {/key}
        {:else if !userTabActive}
          <div class="text-muted-foreground m-auto flex flex-col items-center gap-3">
            {#if active?.error || store.error}
              Couldn't load settings.
              {#if active}<Button variant="outline" onclick={() => active && store.select(active.path)}>Try again</Button>{/if}
            {:else if store.loading || active?.loading}
              Loading settings…
            {:else}
              No settings files available.
            {/if}
          </div>
        {/if}

        {#if !mobile}
          <footer>
            {@render status()}
            <div class="ml-auto flex items-center gap-2">
              <Button type="button" variant="outline" class="h-9 px-4" disabled={saving} onclick={requestClose}>{readOnlyPane ? 'Close' : 'Cancel'}</Button>
              {@render saveButton()}
            </div>
          </footer>
        {/if}
      </div>
    </div>
  </Dialog.Content>
</Dialog.Root>

<AlertDialog.Root
  open={store.discardConfirmation}
  onOpenChange={(open) => {
    if (!open) store.keepEditing();
  }}
>
  <AlertDialog.Portal>
    <AlertDialog.Overlay class="fixed inset-0 z-[60] bg-black/50" />
    <AlertDialog.Content class="bg-background fixed top-1/2 left-1/2 z-[60] grid w-[min(92vw,24rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border p-5 shadow-lg">
      <AlertDialog.Title class="text-lg font-semibold">Discard unsaved changes?</AlertDialog.Title>
      <AlertDialog.Description class="text-muted-foreground text-sm">Close Settings and discard all unsaved edits?</AlertDialog.Description>
      <div class="flex justify-end gap-2">
        <Button variant="outline" onclick={() => store.keepEditing()}>Keep editing</Button>
        <Button variant="destructive" onclick={() => store.discardAndClose()}>Discard</Button>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>

<style>
  .settings {
    --settings-well: color-mix(in oklab, var(--surface-sunken) 55%, var(--background));
    --settings-quiet: color-mix(in oklab, var(--muted-foreground) 85%, var(--foreground));
    --settings-pad: clamp(20px, 3vw, 32px);
    display: flex;
    flex: 1;
    width: 100%;
    min-width: 0;
    min-height: 0;
    padding-bottom: env(safe-area-inset-bottom);
  }
  .settings :global(.settings-list) {
    container-type: inline-size;
    overflow-y: auto;
    overscroll-behavior: contain;
    flex: 1;
    min-height: 0;
    padding: 0 var(--settings-pad) 24px;
    scrollbar-width: thin;
    background: var(--settings-well);
  }
  .page-header,
  footer {
    display: flex;
    align-items: center;
    flex: none;
    gap: 12px;
    padding: 21px var(--settings-pad) 17px;
  }
  .mobile-header {
    flex: none;
    padding: max(env(safe-area-inset-top), 6px) 0 10px;
  }
  .path {
    min-width: 0;
    font-family: var(--font-mono);
    font-size: 0.75rem;
    color: var(--muted-foreground);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    direction: rtl;
    text-align: left;
  }
  .mode-picker {
    display: flex;
    flex: none;
    gap: 2px;
    padding: 3px;
    background: var(--settings-well);
    border: 1px solid var(--border);
    border-radius: 11px;
  }
  .mode-picker button {
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
    min-height: 29px;
    padding-inline: 11px;
    cursor: pointer;
    border-radius: 7px;
    color: var(--settings-quiet);
    font-size: 0.8rem;
    font-weight: 510;
  }
  .mode-picker button:hover {
    color: var(--foreground);
  }
  .mode-picker button:disabled {
    opacity: 0.55;
    cursor: default;
  }
  .mode-picker button[aria-pressed='true'] {
    background: var(--card);
    color: var(--card-foreground);
    box-shadow:
      0 1px 3px color-mix(in oklab, var(--foreground) 10%, transparent),
      0 0 0 1px var(--border);
  }
  footer {
    border-top: 1px solid var(--border);
    padding-block: 13px;
  }
  @media (width < 768px) {
    .settings {
      --settings-pad: 14px;
    }
    .mode-picker button {
      min-height: 36px;
      padding-inline: 8px;
    }
  }
</style>
