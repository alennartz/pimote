<script lang="ts">
  import { untrack } from 'svelte';
  import Check from '@lucide/svelte/icons/check';
  import Plug from '@lucide/svelte/icons/plug';
  import type { OnboardingStatusResponseData } from '@pimote/shared';
  import { getAppName } from '#lib/branding.js';
  import { sendManagerRequest, type SentManagerRequest } from '#lib/manager-request.js';
  import { connection } from '#lib/stores/connection.svelte.js';
  import { loginStore } from '#lib/stores/login-store.js';
  import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
  import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';

  let { visible = $bindable(false) }: { visible?: boolean } = $props();
  const request = 'Help me get started with Pimote. Check my setup, help me find my projects and set up subagents. Ask me before making changes.';
  const appName = getAppName();
  const button = 'min-h-11 rounded-lg border px-4 py-2 text-sm font-medium hover:bg-accent disabled:opacity-50';
  const primary = 'bg-primary text-primary-foreground min-h-11 rounded-lg px-4 py-2 text-sm font-semibold hover:bg-primary/85 disabled:opacity-50';
  let status = $state<OnboardingStatusResponseData>();
  let checking = $state(false);
  let starting = $state(false);
  let failed = $state(false);
  let sent = $state<SentManagerRequest>();
  let dismissal = $state<'saving' | 'failed'>();
  let heading: HTMLHeadingElement | undefined = $state();
  const loginOpen = $derived(loginStore.state.flow !== 'idle');
  const inProgress = $derived(starting || !!sent || !!dismissal);
  const busy = $derived(!connection.ready || checking || inProgress);

  function isStatus(data: unknown): data is OnboardingStatusResponseData {
    return !!data && typeof data === 'object' && 'pending' in data && typeof data.pending === 'boolean' && 'managerReady' in data && typeof data.managerReady === 'boolean';
  }

  async function checkConfiguration() {
    checking = true;
    try {
      const response = await connection.send({ type: 'get_onboarding_status' });
      if (!response.success || !isStatus(response.data)) return;
      status = response.data;
      failed = false;
      if (status.pending && !connection.managerRoot) void workspaceStore.ensureLoaded();
    } catch {
      // The next connection will check again. Older servers don't support setup.
    } finally {
      checking = false;
    }
  }

  $effect(() => {
    if (!connection.ready || loginOpen) return;
    untrack(() => {
      if (!inProgress && status?.pending !== false) void checkConfiguration();
    });
  });

  $effect(() => {
    visible = Boolean(status?.pending && !inProgress);
    if (!loginOpen) heading?.focus();
  });

  async function connectProvider() {
    try {
      await loginStore.open();
    } catch {
      loginStore.close();
    }
  }

  async function startSetup() {
    if (busy || !connection.managerRoot) return;
    starting = true;
    try {
      const result = await sendManagerRequest(connection.managerRoot, request);
      if (result.success) sent = result;
      else failed = true;
    } finally {
      starting = false;
    }
  }

  async function dismiss() {
    if (dismissal === 'saving') return;
    dismissal = 'saving';
    sent = undefined;
    const response = await connection.send({ type: 'dismiss_onboarding' }).catch(() => null);
    if (!response?.success) {
      dismissal = 'failed';
      return;
    }
    status = { pending: false, managerReady: false };
    dismissal = undefined;
  }

  // A chat acknowledgement queues the request; credentials can still fail at kickoff or in Pi's first turn.
  $effect(() => {
    if (!sent) return;
    const session = sessionRegistry.sessions[sent.sessionId];
    if (!session || session.isStreaming) return;
    const reply = session.messages.slice(sent.startIndex).findLast((message) => message.role === 'assistant');
    if (!session.chat?.kickoff?.error && !reply) return;
    if (reply && !reply.errorMessage && !reply.aborted && reply.content.some((block) => block.type === 'text' && block.text?.trim())) {
      void dismiss();
    } else {
      failed = true;
      sent = undefined;
    }
  });
</script>

{#if dismissal === 'failed'}
  <div
    role="alert"
    class="bg-background text-foreground fixed top-4 left-1/2 z-40 flex w-max max-w-[95vw] -translate-x-1/2 items-center gap-3 rounded-xl border p-3 text-sm shadow-lg"
  >
    Couldn’t save your setup progress. The welcome screen may appear again.
    <button class={button} disabled={!connection.ready} onclick={dismiss}>Retry saving</button>
  </div>
{:else if status?.pending && !inProgress}
  <div class="bg-background text-foreground fixed inset-0 z-40 overflow-y-auto" inert={loginOpen} role="dialog" aria-modal="true" aria-labelledby="welcome-heading">
    <header class="welcome-header bg-secondary/40 flex items-center gap-3 border-b px-5 py-3">
      <img src="/pwa/icon-192.png" alt="" class="size-8 rounded-lg" />
      <span class="font-semibold">{appName}</span>
      <span class="text-muted-foreground ml-auto text-xs">Local · This computer</span>
    </header>
    <div class="mx-auto flex w-full max-w-xl flex-col items-start gap-5 px-5 py-9 sm:py-16">
      <img src="/pwa/icon-192.png" alt="" class="size-16 rounded-2xl" />
      <h1 id="welcome-heading" tabindex="-1" bind:this={heading} class="text-3xl font-semibold tracking-tight outline-none">Welcome to {appName}</h1>
      <p class="text-muted-foreground -mt-2 text-[15px] leading-relaxed">Manager can help you find your projects and set up Pi to work with multiple agents.</p>
      {#if failed}
        <p role="alert" class="bg-destructive/10 text-destructive rounded-xl border p-4 text-sm">
          Manager couldn’t reply. Try again, reconnect your provider, or update your Pi configuration.
          <button class="underline" disabled={busy} onclick={checkConfiguration}>{checking ? 'Checking…' : 'Check again'}</button>
        </p>
      {:else}
        <div class="bg-secondary/50 flex w-full items-center gap-3 rounded-xl border p-4" role="status">
          {#if status.managerReady}
            <span class="bg-primary/10 text-primary grid size-9 shrink-0 place-items-center rounded-full"><Check class="size-5" /></span>
            <div>
              <p class="font-medium">Found your Pi configuration</p>
              {#if status.provider || status.model}
                <p class="text-muted-foreground text-sm wrap-anywhere">{[status.provider, status.model].filter(Boolean).join(' · ')}</p>
              {/if}
            </div>
          {:else}
            <Plug class="text-muted-foreground size-5 shrink-0" />
            <div>
              <p class="font-medium">No Pi model found</p>
              <p class="text-muted-foreground text-sm">Sign in with a provider or configure Pi on this computer, then check again.</p>
            </div>
          {/if}
        </div>
      {/if}
      {#if status.managerReady}
        <div class="space-y-2 text-sm leading-relaxed">
          <p class="text-muted-foreground">Starting setup sends this message using your Pi account:</p>
          <blockquote class="border-primary/50 border-l-2 pl-3">{request}</blockquote>
        </div>
      {/if}
      <div class="flex w-full flex-col gap-2 sm:flex-row sm:flex-wrap">
        {#if status.managerReady}
          <button class={primary} disabled={busy || !connection.managerRoot} onclick={startSetup}>
            {failed ? 'Retry setup with Manager' : 'Start setup with Manager'}
          </button>
          {#if failed}<button class={button} disabled={busy} onclick={connectProvider}>Reconnect provider</button>{/if}
        {:else}
          <button class={primary} disabled={busy} onclick={connectProvider}>Connect a provider</button>
          <button class={button} disabled={busy} onclick={checkConfiguration}>{checking ? 'Checking…' : 'Check again'}</button>
        {/if}
        <button class={button} disabled={busy} onclick={dismiss}>Skip for now</button>
      </div>
      {#if !connection.ready}<p role="status" class="text-muted-foreground text-sm">Reconnecting…</p>{/if}
    </div>
  </div>
{/if}

<style>
  :global(html[data-pimote-desktop]) .welcome-header {
    display: none;
  }
</style>
