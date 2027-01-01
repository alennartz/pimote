<script lang="ts">
  import Bell from '@lucide/svelte/icons/bell';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import Server from '@lucide/svelte/icons/server';
  import Watch from '@lucide/svelte/icons/watch';
  import SwitchRow from '#lib/components/SwitchRow.svelte';
  import { phone } from '#lib/phone.svelte.js';
  import type { PhoneSettings, PhoneSettingsAction } from '#lib/phone-settings.js';
  import { userIdentity } from '#lib/stores/user-identity.svelte.js';
  import SettingsGroup from './SettingsGroup.svelte';

  let { settings }: { settings: PhoneSettings } = $props();
  const matches = $derived(settings.user === userIdentity.connectionName);
  const signedOut = $derived(settings.access === 'signedOut');
  const legacy = $derived(settings.siteCalls === undefined);
  let launchFailed = $state(false);

  function open(action: PhoneSettingsAction, data?: { enabled: boolean }) {
    launchFailed = !phone.open(action, data);
  }
</script>

{#snippet link(action: PhoneSettingsAction, label: string, detail: string)}
  <button type="button" class="flex min-h-11 w-full items-center gap-3 py-3 text-left" aria-label={label} aria-describedby={action} onclick={() => open(action)}>
    <span class="min-w-0 flex-1 font-medium">
      {label}
      <span id={action} aria-live={action === 'settings.watch' ? 'polite' : undefined} class="mt-0.5 block text-xs font-normal break-words text-(--settings-quiet)">{detail}</span>
    </span>
    {#if legacy || action === 'settings.servers' || action === 'settings.drive' || action === 'settings.permission'}
      <ChevronRight class="text-muted-foreground size-4 shrink-0" />
    {/if}
  </button>
{/snippet}

<div class="settings-list">
  {#if launchFailed || settings.error}
    <p class="text-destructive mt-4 text-sm" role="alert">{launchFailed ? 'Couldn’t open Pimote on Android. Try again.' : settings.error}</p>
  {/if}
  <SettingsGroup title="Connection" icon={Server}>
    {@render link('settings.servers', 'Servers and profiles', `${location.host} · ${settings.user}`)}
    {#if legacy}
      {@render link('settings.profile', 'Calls and alerts', signedOut ? 'Sign in required' : settings.access === 'signedIn' ? 'Signed in' : 'Using network access')}
    {:else}
      {@render link('settings.browser', 'Open in browser', location.host)}
      {#if settings.access === 'signedIn'}
        {@render link('settings.signOut', 'Sign out', 'Turn off calls and alerts on this phone')}
      {:else}
        {@render link('settings.signIn', 'Sign in', signedOut ? 'Required for calls and alerts' : 'Currently using network access')}
      {/if}
      {#if settings.siteCalls}
        {@render link('settings.resetCalls', 'Reset call permission', 'Ask again before this site can start Android calls')}
      {/if}
    {/if}
    {#if !matches}
      <p class="py-3 text-xs break-words" role="status">
        You’re using <b>{userIdentity.connectionName}</b> here. To make calls, choose <b>{settings.user}</b> in Settings → User or switch this phone’s profile.
      </p>
    {:else if !settings.current}
      <p class="py-3 text-xs break-words text-(--settings-quiet)">Select this profile in Servers and profiles to use your watch and Drive.</p>
    {/if}
  </SettingsGroup>
  <SettingsGroup title="Notifications" icon={Bell}>
    <div class="py-2">
      <div class="font-medium">
        <SwitchRow
          label="Conversation alerts"
          checked={settings.notifications}
          disabled={!matches || (signedOut && !settings.notifications)}
          toggle={() => open('settings.notifications', { enabled: !settings.notifications })}
        />
      </div>
      {#if settings.notifications}
        <p role="status" class="pb-1 text-xs text-(--settings-quiet)">{settings.notificationStatus}</p>
      {/if}
    </div>
    {@render link('settings.permission', 'Android notification settings', settings.permission ? 'Allowed' : 'Not allowed')}
  </SettingsGroup>
  {#if matches && settings.current && !signedOut}
    <SettingsGroup title="Watch and car" icon={Watch}>
      {@render link('settings.watch', legacy ? 'Watch' : 'Sync watch', settings.watch ?? 'Connect a watch')}
      {@render link('settings.drive', 'Drive', 'Android Auto and driving shortcuts')}
    </SettingsGroup>
  {/if}
</div>
