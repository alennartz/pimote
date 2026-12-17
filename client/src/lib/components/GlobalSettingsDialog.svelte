<script lang="ts">
  import { untrack } from 'svelte';
  import { isConfigurationFile, type GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import UserSettings from '#lib/settings/UserSettings.svelte';
  import { serverCapabilities } from '../stores/server-capabilities.svelte.js';
  import { appsStore } from '../stores/apps-store.svelte.js';
  import { AlertDialog } from 'bits-ui';
  import { Button } from '#lib/components/ui/button/index.js';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import BookText from '@lucide/svelte/icons/book-text';
  import Check from '@lucide/svelte/icons/check';
  import ChevronLeft from '@lucide/svelte/icons/chevron-left';
  import FileText from '@lucide/svelte/icons/file-text';
  import LayoutGrid from '@lucide/svelte/icons/layout-grid';
  import Palette from '@lucide/svelte/icons/palette';
  import Plug from '@lucide/svelte/icons/plug';
  import RotateCcw from '@lucide/svelte/icons/rotate-ccw';
  import Settings2 from '@lucide/svelte/icons/settings-2';
  import UserRound from '@lucide/svelte/icons/user-round';
  import SettingsNavigation, { type Pane, type PaneGroup } from '#lib/settings/SettingsNavigation.svelte';
  import SettingsForm from '#lib/settings/SettingsForm.svelte';
  import SettingsSource from '#lib/settings/SettingsSource.svelte';
  import { configurationDocuments, matchesConfiguration } from '#lib/settings/document.js';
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

  const mobile = $derived(viewport === 'mobile');
  let detail = $state(false);
  const index = $derived(mobile && !detail);
  let query = $state('');
  let preferences = $state<ReturnType<typeof UserSettings>>();
  const userStatus = $derived(preferences?.status());
  const userDirty = $derived(userStatus?.dirty ?? false);
  let themeSaveError = $state<string | null>(null);
  let savingTheme = $state(false);
  let saved = $state(false);

  const groups = $derived.by((): PaneGroup[] => {
    const personal: Pane[] = [];
    if (themeStore)
      personal.push({ key: 'appearance', label: 'Appearance', subtitle: 'Color theme and editor', icon: Palette, theme: themeStore.activeTheme, dirty: themeStore.isPreviewing });
    personal.push({
      key: 'user',
      label: 'User',
      subtitle: 'Profile, session queue and live overview',
      keywords: 'auto-advance delay park duration cost',
      icon: UserRound,
      dirty: userDirty,
    });
    const server: Pane[] = [];
    const extra: Pane[] = [];
    if (store.configurationFiles.length)
      server.push({
        key: 'configuration',
        label: 'Configuration',
        subtitle: 'Models, workspaces and server defaults',
        keywords: 'Pimote Pi JSON',
        icon: Settings2,
        dirty: store.configurationFiles.some((file) => file.dirty),
      });
    for (const file of store.files) {
      if (isConfigurationFile(file)) continue;
      const instructions = file.kind === 'instructions';
      const entries = instructions ? server : extra;
      entries.push({
        key: file.path,
        label: instructions ? 'Instructions' : file.label,
        subtitle: instructions ? 'Global AGENTS.md' : file.path,
        icon: instructions ? BookText : FileText,
        dirty: file.dirty,
      });
    }
    server.push({ key: 'integrations', label: 'Integrations', subtitle: 'Connected tools', icon: Plug });
    if (mobile && serverCapabilities.apps) server.push({ key: 'apps', label: 'Apps', subtitle: 'Web apps on this server', icon: LayoutGrid });
    return [
      { label: 'Personal', panes: personal },
      { label: 'Server', panes: server },
      { label: 'Other files', panes: extra },
    ];
  });

  const active = $derived(store.files.find((file) => file.path === store.activePath));
  const key = $derived(index ? null : active && isConfigurationFile(active) ? 'configuration' : (store.activePath ?? store.activeBuiltInTab));
  const current = $derived(groups.flatMap((group) => group.panes).find((pane) => pane.key === key));
  const files = $derived(key === 'configuration' ? store.configurationFiles : !index && active ? [active] : []);
  const documents = $derived(key === 'configuration' ? configurationDocuments(store.configurationFiles) : []);
  const invalid = $derived(documents.find((doc) => doc.file.dirty && (doc.error || doc.validation)));
  const failed = $derived(files.find((file) => file.error));
  const fileError = $derived(failed ? `${failed.label}: ${failed.error}` : invalid ? `${invalid.file.label}: ${invalid.error ?? invalid.validation}` : null);
  const error = $derived(key === 'appearance' ? themeSaveError : (fileError ?? store.error));
  const saving = $derived(savingTheme || !!userStatus?.saving || store.files.some((file) => file.saving));
  const dirty = $derived(files.filter((file) => file.dirty));
  const saveDisabled = $derived(
    saving || (key === 'appearance' ? themeStore?.saveDisabled : key === 'user' ? !userStatus?.canSave : !dirty.length || !!invalid || files.some((file) => !file.loaded)),
  );

  function cancelPreview() {
    themeStore?.cancel();
    themeSaveError = null;
  }

  function select(pane: Pane) {
    if (key === 'appearance' && pane.key !== 'appearance') cancelPreview();
    if (pane.key !== 'configuration' || !matchesConfiguration(query)) query = '';
    detail = true;
    saved = false;
    const next = pane.key;
    if (next === 'configuration') void store.select(store.configurationFiles[0].path);
    else if (next === 'user' || next === 'appearance' || next === 'integrations' || next === 'apps') store.selectBuiltInTab(next);
    else void store.select(next);
  }

  function back() {
    if (key === 'appearance') cancelPreview();
    query = '';
    detail = false;
    saved = false;
  }

  function requestClose() {
    if (!saving) store.close(userDirty);
  }

  async function save() {
    if (saveDisabled || store.discardConfirmation) return;
    if (key === 'user') return preferences?.save();
    if (key === 'appearance' && themeStore) {
      themeSaveError = null;
      savingTheme = true;
      try {
        await themeStore.save();
      } catch (error) {
        themeSaveError = error instanceof Error ? error.message : String(error);
        return;
      } finally {
        savingTheme = false;
      }
    } else {
      const results = await Promise.all(dirty.map((file) => store.save(file.path)));
      if (!results.every(Boolean) || dirty.length) return;
      saved = true;
    }
    if (mobile) back();
  }

  $effect(() => {
    if (!store.open) {
      detail = false;
      query = '';
      saved = false;
      untrack(cancelPreview);
    }
  });
  $effect(() => {
    if (key === 'apps' && current) void untrack(() => appsStore.ensureLoaded());
    if ((key === 'appearance' || key === 'apps') && !current) {
      if (mobile) detail = false;
      else void untrack(() => store.select(null));
    }
  });
</script>

{#snippet saveButton()}
  {#if key !== 'integrations' && key !== 'apps'}
    <Button class="min-w-[4.5rem] max-md:min-h-11 md:h-9" disabled={saveDisabled} onclick={save}>
      {saving ? 'Saving…' : key === 'appearance' && !mobile ? 'Save theme' : 'Save'}
    </Button>
  {/if}
{/snippet}

{#snippet status()}
  {#if error}
    <p role="alert" class="text-destructive min-w-0 text-xs break-words">{error}</p>
  {:else if saved && !dirty.length}
    <span role="status" class="text-status-connected flex items-center gap-1.5 text-xs"><Check class="size-4" />Saved</span>
  {:else if current?.dirty}
    <span role="status" class="text-muted-foreground text-xs">Unsaved changes</span>
  {:else if files.some((file) => file.loaded && !file.exists)}
    <span role="status" class="text-muted-foreground text-xs">New files are created when you save edits.</span>
  {/if}
  {#if dirty.length}
    <Button
      variant="ghost"
      size="sm"
      disabled={saving}
      class="text-muted-foreground max-md:ml-auto max-md:min-h-11"
      onclick={() => {
        for (const file of dirty) store.revert(file.path);
        saved = false;
      }}
    >
      <RotateCcw />Revert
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
      if (saving) return;
      if (mobile && !index) back();
      else requestClose();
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
    <Dialog.Description class="sr-only">Manage your profile and server settings.</Dialog.Description>
    <div class="settings">
      {#if !mobile}
        <SettingsNavigation {groups} {current} {mobile} bind:query {select} disabled={saving} />
      {/if}
      <div class="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
        {#if mobile}
          <header class="mobile-header border-b">
            <div class="grid min-h-11 grid-cols-[1fr_auto_1fr] items-center gap-1 px-2">
              {#if index}<span></span>{:else}<Button variant="ghost" class="min-h-11 gap-0 justify-self-start px-1" disabled={saving} onclick={back}>
                  <ChevronLeft />Settings
                </Button>{/if}
              <h2 class="max-w-[43vw] truncate font-semibold">{current?.label ?? 'Settings'}</h2>
              <div class="justify-self-end">
                {#if index}<Button variant="ghost" class="min-h-11 px-2" disabled={saving} onclick={requestClose}>Done</Button>{:else}{@render saveButton()}{/if}
              </div>
            </div>
            {#if error || dirty.length}<div class="flex items-center gap-2 px-(--settings-pad) py-1">{@render status()}</div>{/if}
          </header>
        {:else}
          <header class="page-header border-b">
            <div class="min-w-0 flex-1">
              <h2 class="truncate text-xl font-semibold tracking-tight">{current?.label ?? 'Settings'}</h2>
              {#if current}<div class="text-muted-foreground mt-0.5 truncate text-[0.8rem]" title={active && key !== 'configuration' ? active.path : current.subtitle}>
                  {active && key !== 'configuration' ? active.path : current.subtitle}
                </div>{/if}
            </div>
          </header>
        {/if}
        <UserSettings
          bind:this={preferences}
          active={key === 'user'}
          oncomplete={() => {
            if (mobile) back();
            else if (!store.hasDirtyDrafts()) store.close();
          }}
        />
        {#if index}
          <SettingsNavigation {groups} {mobile} bind:query {select} disabled={saving} />
        {:else if key === 'appearance' && themeStore}
          <AppearanceSettings store={themeStore} {viewport} embedded />
        {:else if key === 'integrations'}
          <IntegrationsSettings dirty={store.hasDirtyDrafts() || userDirty} onopen={() => store.close()} />
        {:else if key === 'apps'}
          <div class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-6"><AppsSection /></div>
        {:else if files.length && files.every((file) => file.loaded)}
          {#if key === 'configuration'}
            <SettingsForm {documents} {store} {themeStore} {mobile} bind:query />
          {:else if active}
            {#key active.path}<SettingsSource file={active} {store} {mobile} />{/key}
          {/if}
        {:else if key !== 'user'}
          <div class="text-muted-foreground m-auto flex flex-col items-center gap-3">
            {#if failed || store.error}
              Couldn't load settings.
              {#if failed}<Button variant="outline" onclick={() => store.select(failed.path)}>Try again</Button>{/if}
            {:else if store.loading || files.some((file) => file.loading)}Loading settings…{:else}No settings files available.{/if}
          </div>
        {/if}
        {#if !mobile}
          <footer>
            {@render status()}
            <div class="ml-auto flex items-center gap-2">
              <Button type="button" variant="outline" class="h-9 px-4" disabled={saving} onclick={requestClose}>
                {key === 'apps' || key === 'integrations' ? 'Close' : 'Cancel'}
              </Button>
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
  footer {
    border-top: 1px solid var(--border);
    padding-block: 13px;
  }
  @media (width < 768px) {
    .settings {
      --settings-pad: 14px;
    }
  }
</style>
