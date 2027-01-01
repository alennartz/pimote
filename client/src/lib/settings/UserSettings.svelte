<script lang="ts">
  import { durationLabel, parseMinutes } from '#lib/components/parking-duration.js';
  import {
    DEFAULT_USER_NAME,
    defaultAdvanceDelay,
    defaultCostBands,
    defaultParkMinutes,
    defaultQueuePriorityPosition,
    defaultTranscriptWidth,
    isAdvanceDelay,
    isCostBands,
    isParkMinutes,
    isTranscriptWidth,
    minTranscriptWidth,
    type TranscriptWidth,
    type QueuePriorityPosition,
    type RotationAction,
  } from '@pimote/shared';
  import type { ListUsersResponseData, UserSummary } from '@pimote/shared';
  import { phone } from '#lib/phone.svelte.js';
  import { connection } from '../stores/connection.svelte.js';
  import { getUser } from '../stores/persistence.js';
  import { userIdentity } from '../stores/user-identity.svelte.js';
  import { rotation } from '../stores/rotation.svelte.js';
  import SwitchRow from '#lib/components/SwitchRow.svelte';
  import { Input } from '#lib/components/ui/input/index.js';
  import ParticipantIconPicker from '#lib/agents/ParticipantIconPicker.svelte';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
  import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
  import UserRound from '@lucide/svelte/icons/user-round';
  import AlignLeft from '@lucide/svelte/icons/align-left';
  import ListChecks from '@lucide/svelte/icons/list-checks';
  import ChartNoAxesColumn from '@lucide/svelte/icons/chart-no-axes-column';
  import SettingsGroup from './SettingsGroup.svelte';
  import Palette from '@lucide/svelte/icons/palette';
  import ThemePicker from './ThemePicker.svelte';
  import type { ThemeStore } from '#lib/stores/theme-store.svelte.js';

  let { active, mobile, oncomplete, themeStore }: { active: boolean; mobile: boolean; oncomplete: () => void; themeStore: ThemeStore | null } = $props();
  let saveError = $state<string | null>(null);
  let icon = $state<File | null>();
  const previewing = $derived(!!themeStore?.isPreviewing);

  let userName = $state(getUser() ?? '');
  let persistedUser = $state(getUser() ?? '');
  let profiles = $state<UserSummary[]>([]);
  let chipsStale = $state(false);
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
  const savedPosition = $derived(rotation.snapshot.queuePriorityPosition ?? defaultQueuePriorityPosition);
  let positionDraft = $state<QueuePriorityPosition | null>(null);
  const queuePriorityPosition = $derived(positionDraft ?? savedPosition);
  const positionDirty = $derived(queuePriorityPosition !== savedPosition);
  const savedWidth = $derived(rotation.snapshot.transcriptWidth ?? defaultTranscriptWidth);
  let widthDraft = $state.raw<TranscriptWidth | null>(null);
  const transcriptWidth = $derived(widthDraft ?? savedWidth);
  const widthDirty = $derived(transcriptWidth.pixels !== savedWidth.pixels || transcriptWidth.fullWidth !== savedWidth.fullWidth);
  const savedBands = $derived(rotation.snapshot.costBands ?? defaultCostBands);
  let bandDraft = $state.raw<readonly number[] | null>(null);
  const bands = $derived(bandDraft ?? savedBands);
  const bandsDirty = $derived(bands.some((value, i) => value !== savedBands[i]));
  const otherPreferencesDirty = $derived(bandsDirty || parkDirty || positionDirty || widthDirty);
  const preferencesDirty = $derived(autoDirty || otherPreferencesDirty);
  const profileLocked = $derived(preferencesDirty || icon !== undefined || previewing || savingUser);
  const validDurationSettings = $derived(isAdvanceDelay(delay) && isParkMinutes(parkMinutes));
  const bandLabels = [
    { name: 'Typical', color: 'bg-foreground' },
    { name: 'Elevated', color: 'bg-primary' },
    { name: 'High', color: 'bg-warning' },
    { name: 'Very high', color: 'bg-destructive' },
  ];
  let trimmedName = $derived(userName.trim());
  const switchingProfile = $derived(trimmedName !== '' && trimmedName !== persistedUser);
  let userDirty = $derived(switchingProfile || preferencesDirty || icon !== undefined);
  let currentUser = $derived(userIdentity.connectionName);
  let adoptedProfileKnown = $derived(profiles.some((profile) => profile.name === trimmedName));

  export function status() {
    return {
      dirty: userDirty,
      saving: savingUser,
      error: saveError,
      canSave: (userDirty || previewing) && (!previewing || !themeStore?.saveDisabled) && validDurationSettings && isCostBands(bands) && isTranscriptWidth(transcriptWidth),
    };
  }

  $effect(() => {
    if (autoDraft === rotation.snapshot.autoAdvance) autoDraft = null;
    if (delayDraft === savedDelay) delayDraft = null;
    if (!bandsDirty) bandDraft = null;
    if (!positionDirty) positionDraft = null;
    if (!widthDirty) widthDraft = null;
  });

  $effect(() => {
    if (active) void fetchProfiles();
    else saveError = null;
  });

  $effect(() => {
    if (active && chipsStale && connection.ready) void fetchProfiles();
  });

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

  function toggleFullWidth() {
    const pixels = isTranscriptWidth(transcriptWidth) ? transcriptWidth.pixels : savedWidth.pixels;
    widthDraft = { pixels, fullWidth: !transcriptWidth.fullWidth };
  }

  function editBand(index: number, amount: number) {
    bandDraft = bands.map((value, i) => (i === index ? amount : value));
  }

  export async function save(): Promise<void> {
    if (savingUser || !status().canSave || !isCostBands(bands)) return;
    if (switchingProfile) return switchProfile(trimmedName);
    const action: RotationAction = otherPreferencesDirty
      ? {
          op: 'preferences',
          ...(bandsDirty && { costBands: bands }),
          ...(parkDirty && { parkMinutes }),
          ...(positionDirty && { queuePriorityPosition }),
          ...(widthDirty && { transcriptWidth }),
        }
      : { op: 'auto', enabled: autoAdvance };
    if (autoDirty) {
      action.enabled = autoAdvance;
      action.delaySeconds = delay;
    }
    savingUser = true;
    saveError = null;
    try {
      if (icon !== undefined) {
        await conversationDirectory.saveUserIcon(icon ? await icon.text() : null);
        icon = undefined;
      }
      if (themeStore?.isPreviewing) await themeStore.save();
      if (!preferencesDirty || (await rotation.act(action))) {
        bandDraft = null;
        parkDraft = null;
        positionDraft = null;
        widthDraft = null;
        delayDraft = null;
        autoDraft = null;
        if (active) oncomplete();
      }
    } catch (error) {
      saveError = error instanceof Error ? error.message : String(error);
    } finally {
      savingUser = false;
    }
  }

  /** Clear the connection's restore seed so a fresh profile cannot adopt
   * the open-conversation list from the previous one. */
  function switchProfile(name: string): void {
    autoDraft = null;
    parkDraft = null;
    userIdentity.setName(name);
    persistedUser = name;
    userName = name;
    chipsStale = true;
    connection.clearSubscribedConversations();
    connection.disconnect();
    connection.connect();
  }
</script>

{#if active}
  <div class="settings-list">
    <SettingsGroup title="Profile" icon={UserRound}>
      <div class="py-4">
        <label class="flex flex-wrap items-center justify-between gap-2 font-medium">
          User name
          <Input
            aria-label="User name"
            placeholder={DEFAULT_USER_NAME}
            autocomplete="off"
            spellcheck="false"
            bind:value={userName}
            disabled={profileLocked}
            class="h-9 font-normal max-md:h-11 md:max-w-[39%]"
          />
        </label>
        {#if switchingProfile}
          <p class="text-foreground mt-2 text-xs">
            Switch this device to <b>{trimmedName}</b>.
            {#if adoptedProfileKnown}Its conversation list replaces the current one.{:else}This profile’s conversation list starts empty.{/if}
          </p>
        {:else}
          <p class="mt-2 text-xs text-(--settings-quiet)">Devices using the same name share open conversations and preferences. No password is required.</p>
        {/if}
        {#if phone.settings && phone.settings.user !== (switchingProfile ? trimmedName : currentUser)}
          <p class="mt-2 text-xs break-words text-(--settings-quiet)">
            Android uses <b>{phone.settings.user}</b>. To make calls, choose the same profile in Settings → This phone.
          </p>
        {/if}
        {#if !switchingProfile}
          <fieldset disabled={savingUser}>
            <ParticipantIconPicker kind="human" id={userIdentity.connectionName} bind:icon />
          </fieldset>
        {/if}
        {#if profiles.length}
          <div class="text-muted-foreground mt-4 mb-2 text-xs font-medium">Profiles on this server</div>
          <div class="flex flex-wrap gap-2">
            {#each profiles as profile (profile.name)}
              <button
                type="button"
                aria-pressed={profile.name === currentUser}
                disabled={profileLocked}
                class="hover:bg-surface-hover flex min-w-0 items-center gap-1.5 rounded-full border px-3 py-1 text-xs disabled:opacity-50 max-md:min-h-11 {profile.name ===
                currentUser
                  ? 'border-ring bg-surface-hover'
                  : 'border-border bg-background'}"
                onclick={() => (userName = profile.name)}
              >
                <ParticipantIcon kind="human" id={profile.name} />
                <span class="truncate">{profile.name}</span><span class="text-muted-foreground shrink-0">
                  {profile.conversationCount}
                  {profile.conversationCount === 1 ? 'conversation' : 'conversations'}
                </span>
              </button>
            {/each}
          </div>
        {/if}
      </div>
    </SettingsGroup>

    {#if themeStore?.catalog}
      {@const themes = themeStore}
      <SettingsGroup title="Appearance" icon={Palette}>
        <fieldset class="min-w-0 space-y-3 py-4" disabled={savingUser || switchingProfile}>
          {#if themes.isPreviewing}
            <div class="flex items-center justify-between gap-2">
              <p class="text-xs" role="status"><strong>Previewing {themes.activeTheme?.name}</strong>. Other devices still use the saved theme.</p>
              <button
                type="button"
                class="text-muted-foreground min-h-11 shrink-0 px-1 text-xs underline underline-offset-2"
                onclick={() => {
                  themes.cancel();
                  saveError = null;
                }}
              >
                Cancel preview
              </button>
            </div>
          {:else}
            <p class="text-xs text-(--settings-quiet)">Preview a theme for the interface and editor. Save to use it on all your devices.</p>
            <p class="sr-only" role="status">Showing the saved theme.</p>
          {/if}
          <ThemePicker
            label="Themes"
            themes={themeStore.catalog.themes}
            defaultThemeId={themeStore.catalog.defaultThemeId}
            selected={themes.effectiveSelectionId}
            change={(id) => {
              saveError = null;
              themes.preview(id);
            }}
          />
        </fieldset>
      </SettingsGroup>
    {/if}

    {#if !mobile}
      <SettingsGroup title="Transcript" icon={AlignLeft}>
        <div class="py-3">
          <label class="flex items-center justify-between gap-2 font-medium">
            Maximum width
            <span class="flex items-center gap-2 text-xs font-normal">
              <Input
                type="number"
                min={minTranscriptWidth}
                step="1"
                aria-label="Transcript width in pixels"
                class="h-9 w-24 tabular-nums"
                value={transcriptWidth.pixels}
                disabled={switchingProfile || savingUser || transcriptWidth.fullWidth}
                oninput={(event) => (widthDraft = { ...transcriptWidth, pixels: event.currentTarget.valueAsNumber })}
              />
              px
            </span>
          </label>
          {#if !isTranscriptWidth(transcriptWidth)}
            <p class="text-destructive mt-2 text-xs">Enter a whole number of at least {minTranscriptWidth} pixels.</p>
          {/if}
          <div class="font-medium">
            <SwitchRow label="Use all available space" checked={transcriptWidth.fullWidth} disabled={switchingProfile || savingUser} toggle={toggleFullWidth} />
          </div>
          <p class="text-xs leading-normal text-(--settings-quiet)">
            The default is {defaultTranscriptWidth.pixels} px. Full width leaves room for the work queue.
          </p>
        </div>
      </SettingsGroup>
    {/if}

    <SettingsGroup title="Work queue" icon={ListChecks}>
      <div class="py-3">
        <div class="font-medium">
          <SwitchRow
            label="Highest priority at top"
            checked={queuePriorityPosition === 'top'}
            disabled={switchingProfile || savingUser}
            toggle={() => (positionDraft = queuePriorityPosition === 'top' ? 'bottom' : 'top')}
          />
        </div>
        <p class="text-xs leading-normal text-(--settings-quiet)">
          By default, the highest-priority conversations appear at the bottom. This setting doesn’t change which conversation comes next.
        </p>
      </div>
      <div class="py-3">
        <div class="font-medium"><SwitchRow label="Auto-advance" checked={autoAdvance} disabled={switchingProfile || savingUser} toggle={() => (autoDraft = !autoAdvance)} /></div>
        <p class="text-xs leading-normal text-(--settings-quiet)">
          {#if switchingProfile}Save your profile switch before changing Auto-advance.
          {:else}Move to the next waiting conversation after you send or answer, then review completed work.{/if}
        </p>
      </div>
      <div class="py-4">
        <label class="flex items-center justify-between gap-2 font-medium">
          Switch after
          <span class="flex items-center gap-2 text-xs font-normal">
            <Input
              type="number"
              min="0"
              max="60"
              step="1"
              aria-label="Auto-advance delay in seconds"
              class="h-9 w-20 tabular-nums max-md:h-11"
              value={delay}
              disabled={switchingProfile || savingUser}
              oninput={(event) => (delayDraft = event.currentTarget.valueAsNumber)}
            />
            seconds
          </span>
        </label>
        <p class="mt-1 text-xs text-(--settings-quiet)">Use 0–60 whole seconds. Zero switches immediately, as in Live overview.</p>
      </div>
      <div class="py-4">
        <label class="flex items-center justify-between gap-2 font-medium">
          Default park duration
          <Input
            class="h-9 w-32 font-normal max-md:h-11"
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
        <p class="mt-1 text-xs text-(--settings-quiet)">Tap the clock to park for this long. Try 45m, 1h 30m or 2d. Numbers alone mean minutes.</p>
        {#if !isParkMinutes(parkMinutes)}<p class="text-destructive mt-2 text-xs">Enter a duration from 1 minute to 365 days.</p>{/if}
      </div>
    </SettingsGroup>
    <SettingsGroup title="Live overview" icon={ChartNoAxesColumn}>
      <fieldset class="py-4" disabled={switchingProfile || savingUser}>
        <div class="flex items-center justify-between gap-2">
          <span class="text-sm font-medium">Cost colors</span>
          <button type="button" class="text-muted-foreground hover:text-foreground text-xs underline underline-offset-2" onclick={() => (bandDraft = defaultCostBands)}>
            Reset to defaults
          </button>
        </div>
        <p class="text-muted-foreground mt-1 text-xs leading-normal">
          Set the starting cost for each color in USD. Totals below the first cutoff use the <span class="text-status-connected font-medium">Low</span> color.
        </p>
        <div class="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-4">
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
    </SettingsGroup>
  </div>
{/if}
