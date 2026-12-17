<script lang="ts">
  import { tick, untrack } from 'svelte';
  import type { EditorView } from '@codemirror/view';
  import { durationLabel, parseMinutes } from './parking-duration.js';
  import { defaultAdvanceDelay, defaultCostBands, defaultParkMinutes, isAdvanceDelay, isCostBands, isParkMinutes, type RotationAction } from '@pimote/shared';
  import type { ListUsersResponseData, UserSummary } from '@pimote/shared';
  import type { GlobalSettingsStore } from '#lib/stores/global-settings.svelte.js';
  import { connection } from '../stores/connection.svelte.js';
  import { getUser } from '../stores/persistence.js';
  import { userIdentity } from '../stores/user-identity.svelte.js';
  import { rotation } from '../stores/rotation.svelte.js';
  import SwitchRow from './SwitchRow.svelte';
  import { serverCapabilities } from '../stores/server-capabilities.svelte.js';
  import { appsStore } from '../stores/apps-store.svelte.js';
  import { inferLanguageFromPath } from '#lib/editor-language.js';
  import { isValidTagName, wrapWithTag } from '#lib/tag-wrap.js';
  import { AlertDialog } from 'bits-ui';
  import { Button } from '#lib/components/ui/button/index.js';
  import { ScrollArea } from '#lib/components/ui/scroll-area/index.js';
  import { Input } from '#lib/components/ui/input/index.js';
  import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from '#lib/components/ui/dropdown-menu/index.js';
  import ChevronDown from '@lucide/svelte/icons/chevron-down';
  import Check from '@lucide/svelte/icons/check';
  import CodeEditorDialog from './CodeEditorDialog.svelte';
  import AppearanceSettings from './AppearanceSettings.svelte';
  import AppsSection from './AppsSection.svelte';
  import IntegrationsSettings from './IntegrationsSettings.svelte';
  import type { ThemeStore } from '../stores/theme-store.svelte.js';
  import { globalSettingsPresentation } from './global-settings-presentation.js';

  const DIRECT_TAB_LIMIT = 4;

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
  let presentation = $derived(globalSettingsPresentation({ viewport, path: active?.path ?? '', dirty: active?.dirty ?? false }));
  let editorView = $state<EditorView | null>(null);
  let tagInputVisible = $state(false);
  let tagName = $state('');
  let tagInputEl = $state<HTMLInputElement | null>(null);

  // User — device identity and shared profile preferences.
  // State lives here; the server's profile list refreshes from list_users on
  // dialog open and tab select, and after a save once the socket is back.
  let userTabActive = $derived(store.activeBuiltInTab === 'user');
  let appearanceTabActive = $derived(store.activeBuiltInTab === 'appearance' && themeStore !== null);
  let appsTabActive = $derived(store.activeBuiltInTab === 'apps' && viewport === 'mobile' && serverCapabilities.apps);
  const integrationsTabActive = $derived(store.activeBuiltInTab === 'integrations');
  const readOnlyPane = $derived(appsTabActive || integrationsTabActive);
  let userName = $state(getUser() ?? '');
  let persistedUser = $state(getUser() ?? '');
  let profiles = $state<UserSummary[]>([]);
  let chipsStale = $state(false);
  let themeSaveError = $state<string | null>(null);

  let autoDraft = $state<boolean | null>(null);
  let savingUser = $state(false);
  const autoAdvance = $derived(autoDraft ?? rotation.snapshot.autoAdvance);
  const savedDelay = $derived(rotation.snapshot.delaySeconds ?? defaultAdvanceDelay);
  let delayDraft = $state<number | null>(null);
  const delay = $derived(delayDraft ?? savedDelay);
  const autoDirty = $derived(autoAdvance !== rotation.snapshot.autoAdvance || delay !== savedDelay);
  const savedParkMinutes = $derived(rotation.snapshot.parkMinutes ?? defaultParkMinutes);
  let parkDraft = $state<string | null>(null);
  const parkMinutes = $derived(parkDraft === null ? savedParkMinutes : parseMinutes(parkDraft));
  const parkDirty = $derived(parkMinutes !== savedParkMinutes);
  const savedBands = $derived(rotation.snapshot.costBands ?? defaultCostBands);
  let bandDraft = $state.raw<readonly number[] | null>(null);
  const bands = $derived(bandDraft ?? savedBands);
  const bandsDirty = $derived(bands.some((value, i) => value !== savedBands[i]));
  const preferencesDirty = $derived(autoDirty || bandsDirty || parkDirty);
  const validDurationSettings = $derived(isAdvanceDelay(delay) && isParkMinutes(parkMinutes));
  const bandLabels = [
    { name: 'Typical', color: 'bg-foreground' },
    { name: 'Elevated', color: 'bg-primary' },
    { name: 'High', color: 'bg-warning' },
    { name: 'Very high', color: 'bg-destructive' },
  ];
  let trimmedName = $derived(userName.trim());
  const switchingProfile = $derived(trimmedName !== '' && trimmedName !== persistedUser);
  let userDirty = $derived(switchingProfile || preferencesDirty);
  let currentUser = $derived(persistedUser === '' ? 'default' : persistedUser);
  let adoptedProfileKnown = $derived(profiles.some((profile) => profile.name === trimmedName));
  let directFiles = $derived(store.files.slice(0, DIRECT_TAB_LIMIT));
  let overflowFiles = $derived(store.files.slice(DIRECT_TAB_LIMIT));
  let overflowFileActive = $derived(overflowFiles.some((file) => file.path === store.activePath));
  let filesMenuOpen = $state(false);

  interface PaneOption {
    key: string;
    label: string;
    dirty: boolean;
    selected: boolean;
    select: () => void;
  }

  // Mobile replaces the tab strip with one picker, so every pane fits without
  // horizontal scrolling.
  let panes = $derived.by<PaneOption[]>(() => {
    const options: PaneOption[] = [];
    if (themeStore) options.push({ key: 'appearance', label: 'Appearance', dirty: false, selected: appearanceTabActive, select: selectAppearanceTab });
    options.push({ key: 'user', label: 'User', dirty: userDirty, selected: userTabActive, select: selectUserTab });
    options.push({ key: 'integrations', label: 'Integrations', dirty: false, selected: integrationsTabActive, select: selectIntegrationsTab });
    if (serverCapabilities.apps) options.push({ key: 'apps', label: 'Apps', dirty: false, selected: appsTabActive, select: selectAppsTab });
    for (const file of store.files) {
      options.push({
        key: file.path,
        label: file.label,
        dirty: file.dirty,
        selected: file.path === store.activePath,
        select: () => selectFile(file.path),
      });
    }
    return options;
  });
  let activePane = $derived(panes.find((pane) => pane.selected) ?? null);
  let tagControlsVisible = $derived(!!active && presentation.language === 'markdown');

  $effect(() => {
    if (!store.open || store.activePath) {
      tagInputVisible = false;
      tagName = '';
    }
  });

  $effect(() => {
    if (autoDraft === rotation.snapshot.autoAdvance) autoDraft = null;
    if (delayDraft === savedDelay) delayDraft = null;
    if (!bandsDirty) bandDraft = null;
  });

  $effect(() => {
    if (!store.open) {
      cancelThemePreview();
      userName = persistedUser;
      autoDraft = null;
      delayDraft = null;
      parkDraft = null;
      bandDraft = null;
    }
  });

  $effect(() => {
    if ((store.activeBuiltInTab === 'appearance' && !appearanceTabActive) || (store.activeBuiltInTab === 'apps' && !appsTabActive)) {
      void untrack(() => store.select(null));
    }
  });

  $effect(() => {
    if (store.open) void fetchProfiles();
  });

  $effect(() => {
    if (userTabActive && chipsStale && connection.ready) void fetchProfiles();
  });

  $effect(() => {
    if (appsTabActive) void untrack(() => appsStore.ensureLoaded());
  });

  function cancelThemePreview(): void {
    themeStore?.cancel();
    themeSaveError = null;
  }

  function selectUserTab(): void {
    cancelThemePreview();
    store.selectBuiltInTab('user');
    filesMenuOpen = false;
    void fetchProfiles();
  }

  function selectAppearanceTab(): void {
    if (!themeStore) return;
    store.selectBuiltInTab('appearance');
    themeSaveError = null;
    filesMenuOpen = false;
  }

  function selectIntegrationsTab(): void {
    cancelThemePreview();
    store.selectBuiltInTab('integrations');
    filesMenuOpen = false;
  }

  function selectAppsTab(): void {
    cancelThemePreview();
    store.selectBuiltInTab('apps');
    filesMenuOpen = false;
  }

  function selectFile(path: string): void {
    cancelThemePreview();
    filesMenuOpen = false;
    void store.select(path);
  }

  async function saveTheme(): Promise<void> {
    if (!themeStore) return;
    themeSaveError = null;
    try {
      await themeStore.save();
    } catch (error) {
      themeSaveError = error instanceof Error ? error.message : String(error);
    }
  }

  async function fetchProfiles(): Promise<void> {
    try {
      const response = await connection.send({ type: 'list_users' });
      const data = response.data as ListUsersResponseData | undefined;
      if (!response.success || !data || !Array.isArray(data.users)) return;
      profiles = data.users;
      chipsStale = false;
    } catch {
      // The socket was not open (dialog opened mid-reconnect, or right after a
      // save). Mark stale so the ready effect retries once the socket settles.
      chipsStale = true;
    }
  }

  function editBand(index: number, amount: number) {
    bandDraft = bands.map((value, i) => (i === index ? amount : value));
  }

  async function saveUser(): Promise<void> {
    if (!userDirty || savingUser || !validDurationSettings || !isCostBands(bands)) return;
    if (switchingProfile) return switchProfile(trimmedName);
    const action: RotationAction =
      bandsDirty || parkDirty ? { op: 'preferences', ...(bandsDirty && { costBands: bands }), ...(parkDirty && { parkMinutes }) } : { op: 'auto', enabled: autoAdvance };
    if (autoDirty) {
      action.enabled = autoAdvance;
      action.delaySeconds = delay;
    }
    savingUser = true;
    try {
      if (await rotation.act(action)) {
        bandDraft = null;
        parkDraft = null;
        delayDraft = null;
        autoDraft = null;
        if (userTabActive && !store.hasDirtyDrafts()) store.close();
      }
    } finally {
      savingUser = false;
    }
  }

  /** Clear the connection's restore seed so a fresh profile cannot adopt
   * the open-session list from the previous one. */
  function switchProfile(name: string): void {
    autoDraft = null;
    parkDraft = null;
    userIdentity.setName(name);
    persistedUser = name;
    userName = name;
    chipsStale = true;
    connection.clearSubscribedSessions();
    connection.disconnect();
    connection.connect();
  }

  async function showTagInput(): Promise<void> {
    tagInputVisible = !tagInputVisible;
    if (tagInputVisible) {
      await tick();
      if (viewport !== 'mobile') tagInputEl?.focus();
    }
  }

  function applyWrap(tag: string): void {
    const view = editorView;
    if (!active?.loaded || !view || !isValidTagName(tag)) return;
    const { from, to } = view.state.selection.main;
    const result = wrapWithTag(view.state.doc.toString(), from, to, tag);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: result.text }, selection: { anchor: result.from, head: result.to } });
  }
</script>

{#snippet userPane()}
  <div class="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4 sm:gap-5 sm:p-6">
    <div>
      <div class="mb-2 text-sm font-semibold">User name</div>
      <Input aria-label="User name" autocomplete="off" spellcheck="false" bind:value={userName} disabled={preferencesDirty || savingUser} class="sm:max-w-[22rem]" />
      {#if switchingProfile}
        <p class="text-foreground mt-1.5 text-xs leading-normal">
          Switches this device to user <b>{trimmedName}</b>.
          {#if adoptedProfileKnown}Its open-session list replaces the current one.{:else}That profile has no open sessions yet — this device's list starts empty.{/if}
        </p>
      {:else}
        <p class="text-muted-foreground mt-1.5 text-xs leading-normal">
          Every connection that presents the same user shares one open-session set. This name travels with this device only; nothing is authenticated.
        </p>
      {/if}
    </div>
    <div class="border-t pt-4">
      <div class="text-sm font-semibold">
        <SwitchRow label="Auto-advance" checked={autoAdvance} disabled={switchingProfile || savingUser} toggle={() => (autoDraft = !autoAdvance)} />
      </div>
      <p class="text-muted-foreground text-xs leading-normal">
        {#if switchingProfile}
          Save the profile switch before changing Auto-advance.
        {:else}
          Move to the next waiting session after you send or answer, then review completed work. Applies to your profile on every device.
        {/if}
      </p>
      <label class="mt-3 flex items-center gap-2 text-sm">
        Switch after
        <input
          type="number"
          min="0"
          max="60"
          step="1"
          aria-label="Auto-advance delay in seconds"
          class="border-input bg-background w-20 rounded-md border px-2 py-1"
          value={delay}
          disabled={switchingProfile || savingUser}
          oninput={(event) => (delayDraft = event.currentTarget.valueAsNumber)}
        />
        seconds
      </label>
      <p class="text-muted-foreground mt-1 text-xs">Use 0–60 whole seconds. Set 0 to switch immediately after sending or answering. Live overview always switches immediately.</p>
    </div>
    <div class="border-t pt-4">
      <label class="flex flex-wrap items-center gap-3 text-sm font-semibold">
        Default park duration
        <Input
          class="w-32 font-normal"
          aria-label="Default park duration"
          value={parkDraft ?? durationLabel(savedParkMinutes)}
          disabled={switchingProfile || savingUser}
          autocomplete="off"
          spellcheck={false}
          oninput={(event) => (parkDraft = event.currentTarget.value)}
          onblur={() => {
            if (!parkDirty) parkDraft = null;
          }}
        />
      </label>
      <p class="text-muted-foreground mt-1 text-xs">Click or tap the clock to park for this long. Try 45m, 1h 30m or 2d. Numbers alone mean minutes.</p>
      {#if !isParkMinutes(parkMinutes)}<p class="text-destructive mt-2 text-xs">Enter a duration from 1 minute to 365 days.</p>{/if}
    </div>
    <fieldset class="border-t pt-4" disabled={switchingProfile || savingUser}>
      <div class="flex items-center justify-between gap-2">
        <span class="text-sm font-semibold">Live overview · Cost colors</span>
        <button type="button" class="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2" onclick={() => (bandDraft = defaultCostBands)}>
          Reset to defaults
        </button>
      </div>
      <p class="text-muted-foreground mt-1 text-xs leading-normal">
        Set the starting cost for each color in USD. Totals below the first cutoff use the <span class="text-status-connected font-medium">Low</span> color.
      </p>
      <div class="mt-3 grid max-w-md grid-cols-2 gap-3 sm:grid-cols-4">
        {#each bandLabels as band, i (band.name)}
          <label class="min-w-0 text-xs font-medium">
            <span class="mb-1.5 flex items-center gap-1.5"><span class="size-2 rounded-full {band.color}"></span>{band.name}</span>
            <input
              type="number"
              min="0.01"
              step="0.01"
              inputmode="decimal"
              aria-label={`${band.name} cost in USD`}
              class="border-input bg-background w-full rounded-md border px-2 py-1.5 text-base tabular-nums sm:text-sm"
              value={bands[i]}
              oninput={(event) => editBand(i, event.currentTarget.valueAsNumber)}
            />
          </label>
        {/each}
      </div>
      {#if !isCostBands(bands)}<p class="text-destructive mt-2 text-xs">Enter four positive amounts in increasing order.</p>{/if}
    </fieldset>
    <div>
      <div class="text-muted-foreground mb-2 text-xs font-medium tracking-wider uppercase">Profiles on this server</div>
      <div class="flex flex-wrap gap-1.5">
        {#each profiles as profile (profile.name)}
          <button
            type="button"
            disabled={preferencesDirty || savingUser}
            class="rounded-full border px-3 py-1 text-[0.8rem] transition-colors disabled:opacity-50 {profile.name === currentUser
              ? 'border-ring bg-[var(--surface-hover)]'
              : 'border-border bg-[var(--surface-subtle)] hover:bg-[var(--surface-hover)]'}"
            onclick={() => {
              userName = profile.name;
            }}
          >
            {profile.name}<span class="text-muted-foreground ml-1.5 text-[0.7rem]">{profile.sessionCount} {profile.sessionCount === 1 ? 'session' : 'sessions'}</span>
          </button>
        {/each}
      </div>
    </div>
    <p class="text-muted-foreground text-[0.8rem] leading-relaxed">
      Switching to another profile replaces this device's open-session list with that profile's list. Sessions stay put on the server; only this device's view changes.
    </p>
  </div>
{/snippet}

{#snippet tagControls()}
  <Button variant="outline" size="sm" type="button" aria-expanded={tagInputVisible} onclick={() => void showTagInput()}>Tag</Button>
  {#if tagInputVisible}
    <Input
      bind:value={tagName}
      bind:ref={tagInputEl}
      aria-label="Tag name"
      placeholder="tag"
      class="h-8 w-28"
      onkeydown={(event) => {
        if (event.key === 'Enter') {
          event.preventDefault();
          applyWrap(tagName);
        }
      }}
    />
    <Button size="sm" type="button" disabled={!isValidTagName(tagName) || !editorView} onclick={() => applyWrap(tagName)}>Wrap</Button>
  {/if}
{/snippet}

{#snippet appearancePane()}
  {#if themeStore}
    <AppearanceSettings store={themeStore} {viewport} embedded />
  {/if}
{/snippet}

{#snippet integrationsPane()}
  <IntegrationsSettings dirty={store.hasDirtyDrafts() || userDirty} onopen={() => store.close()} />
{/snippet}

{#snippet appsPane()}
  <div class="flex min-h-0 flex-1 flex-col overflow-y-auto p-4 sm:p-6">
    <AppsSection />
  </div>
{/snippet}

<CodeEditorDialog
  open={store.open}
  title={activePane?.label ?? ''}
  accessibleTitle="Global settings files"
  subtitle={appearanceTabActive
    ? 'Interface and code palette'
    : userTabActive
      ? 'Profile and session preferences'
      : appsTabActive
        ? 'Durable web apps on this server'
        : integrationsTabActive
          ? 'Optional tools on this server'
          : (active?.path ?? null)}
  hint={appearanceTabActive
    ? null
    : userTabActive
      ? userDirty
        ? 'Unsaved changes'
        : null
      : readOnlyPane
        ? null
        : active?.loaded && !active.exists
          ? 'New file. It will be created on save.'
          : active?.dirty
            ? 'Unsaved changes'
            : null}
  error={appearanceTabActive ? themeSaveError : userTabActive || readOnlyPane ? null : (store.error ?? active?.error ?? null)}
  saving={userTabActive ? savingUser : (active?.saving ?? false)}
  saveDisabled={appearanceTabActive
    ? (themeStore?.saveDisabled ?? true)
    : userTabActive
      ? !userDirty || !validDurationSettings || !isCostBands(bands)
      : readOnlyPane
        ? true
        : !presentation.actions.saveEnabled || !active?.loaded}
  saveLabel={appearanceTabActive ? 'Save theme' : 'Save'}
  ready={appearanceTabActive || readOnlyPane || (active?.loaded ?? false)}
  editorKey={activePane?.key ?? null}
  toolbarVisible={tagControlsVisible && viewport !== 'mobile'}
  language={readOnlyPane ? null : inferLanguageFromPath(active?.path ?? '')}
  badge={userTabActive ? 'user settings' : store.activeBuiltInTab}
  body={appearanceTabActive && themeStore ? appearancePane : userTabActive ? userPane : appsTabActive ? appsPane : integrationsTabActive ? integrationsPane : null}
  bind:value={
    () => active?.draft ?? '',
    (value) => {
      if (active) store.edit(active.path, value);
    }
  }
  bind:editorView
  {viewport}
  onclose={() => {
    cancelThemePreview();
    store.close();
  }}
  onsave={() => {
    if (appearanceTabActive) {
      void saveTheme();
      return;
    }
    if (userTabActive) {
      void saveUser();
      return;
    }
    if (active) void store.save(active.path);
  }}
>
  {#snippet tabs()}
    {#if viewport === 'mobile'}
      <div class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 py-2">
        <DropdownMenu>
          <DropdownMenuTrigger>
            {#snippet child({ props })}
              <Button
                {...props}
                variant="outline"
                class="h-11 min-w-0 flex-1 basis-[8rem] justify-between gap-2 px-3"
                aria-label={`Settings pane: ${activePane?.label ?? 'Settings'}${activePane?.dirty ? ', unsaved changes' : ''}`}
              >
                <span class="min-w-0 truncate text-left">{activePane?.label ?? 'Settings'}</span>
                <span class="flex shrink-0 items-center gap-1">
                  {#if activePane?.dirty}<span aria-label="Unsaved changes">*</span>{/if}
                  <ChevronDown class="text-muted-foreground size-4" />
                </span>
              </Button>
            {/snippet}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" class="max-h-[min(70dvh,24rem)] overflow-y-auto">
            {#each panes as pane (pane.key)}
              <DropdownMenuItem onclick={() => pane.select()} aria-current={pane.selected ? 'page' : undefined} class="min-w-0 justify-between gap-3">
                <span class="min-w-0 truncate">{pane.label}</span>
                <span class="flex shrink-0 items-center gap-1">
                  {#if pane.dirty}<span aria-label="Unsaved changes">*</span>{/if}
                  {#if pane.selected}<Check class="text-primary size-4" /><span class="sr-only">Current</span>{/if}
                </span>
              </DropdownMenuItem>
            {/each}
          </DropdownMenuContent>
        </DropdownMenu>
        {#if tagControlsVisible}
          <div class="flex min-w-0 flex-wrap items-center gap-1.5">{@render tagControls()}</div>
        {/if}
      </div>
    {:else}
      <div aria-label="Settings files" class="flex min-w-0 shrink-0 items-center border-b px-3 py-2" role="tablist">
        <ScrollArea orientation="horizontal" class="flex-1" viewportProps={{ tabindex: -1 }}>
          <div class="flex gap-1">
            {#if themeStore}
              <Button
                type="button"
                variant={appearanceTabActive ? 'secondary' : 'ghost'}
                role="tab"
                aria-selected={appearanceTabActive}
                class="shrink-0"
                onclick={selectAppearanceTab}
              >
                Appearance
              </Button>
            {/if}
            <Button type="button" variant={userTabActive ? 'secondary' : 'ghost'} role="tab" aria-selected={userTabActive} class="shrink-0" onclick={selectUserTab}>
              User{#if userDirty}<span aria-label="Unsaved changes">*</span>{/if}
            </Button>
            <Button
              type="button"
              variant={integrationsTabActive ? 'secondary' : 'ghost'}
              role="tab"
              aria-selected={integrationsTabActive}
              class="shrink-0"
              onclick={selectIntegrationsTab}
            >
              Integrations
            </Button>
            {#each directFiles as file (file.path)}
              <Button
                type="button"
                variant={file.path === store.activePath ? 'secondary' : 'ghost'}
                role="tab"
                aria-selected={file.path === store.activePath}
                class="max-w-[min(14rem,45vw)] min-w-0 shrink-0"
                onclick={() => selectFile(file.path)}
              >
                <span class="truncate">{file.label}</span>{#if file.dirty}<span aria-label="Unsaved changes">*</span>{/if}
              </Button>
            {/each}
          </div>
        </ScrollArea>
        {#if overflowFiles.length > 0}
          <div class="border-border ml-1 shrink-0 border-l pl-1">
            <DropdownMenu bind:open={filesMenuOpen}>
              <DropdownMenuTrigger>
                <Button
                  type="button"
                  variant={overflowFileActive ? 'secondary' : 'ghost'}
                  size="sm"
                  class="max-w-[min(14rem,40vw)] gap-1 max-md:min-h-11 max-md:px-3"
                  aria-label={overflowFileActive ? `More settings files, current ${active?.label ?? 'file'}` : 'More settings files'}
                  title={overflowFileActive ? `Current file: ${active?.label ?? 'file'}` : 'More settings files'}
                >
                  <span class="truncate">{overflowFileActive ? (active?.label ?? 'More files') : 'More files'}</span>
                  <span class="text-muted-foreground text-xs">+{overflowFiles.length}</span>
                  <ChevronDown class="size-3.5 shrink-0" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" class="max-h-[min(70dvh,24rem)] w-64 max-w-[calc(100vw-1rem)]">
                <DropdownMenuLabel>Additional settings files</DropdownMenuLabel>
                <DropdownMenuSeparator />
                {#each overflowFiles as file (file.path)}
                  <DropdownMenuItem onclick={() => selectFile(file.path)} aria-current={file.path === store.activePath ? 'page' : undefined} class="min-w-0 justify-between gap-3">
                    <span class="min-w-0 truncate">{file.label}</span>
                    <span class="flex shrink-0 items-center gap-1">
                      {#if file.dirty}<span aria-label="Unsaved changes">*</span>{/if}
                      {#if file.path === store.activePath}<Check class="text-primary size-4" /><span class="sr-only">Current</span>{/if}
                    </span>
                  </DropdownMenuItem>
                {/each}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        {/if}
      </div>
    {/if}
  {/snippet}
  {#snippet toolbar()}
    {@render tagControls()}
  {/snippet}
</CodeEditorDialog>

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
      <AlertDialog.Description class="text-muted-foreground text-sm">One or more settings files have unsaved edits.</AlertDialog.Description>
      <div class="flex justify-end gap-2">
        <Button variant="outline" onclick={() => store.keepEditing()}>Keep editing</Button>
        <Button variant="destructive" onclick={() => store.discardAndClose()}>Discard</Button>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>
