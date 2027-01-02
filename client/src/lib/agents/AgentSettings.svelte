<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { goto } from '$app/navigation';
  import { page } from '$app/state';
  import { SvelteMap } from 'svelte/reactivity';
  import Search from '@lucide/svelte/icons/search';
  import Users from '@lucide/svelte/icons/users';
  import X from '@lucide/svelte/icons/x';
  import { AlertDialog } from 'bits-ui';
  import * as Dialog from '#lib/components/ui/dialog/index.js';
  import { Button } from '#lib/components/ui/button/index.js';
  import { conversationDirectory as directory } from '#lib/stores/conversation-directory.svelte.js';
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { countAgentOverrides } from '@pimote/shared';
  import { policyError } from './agent-policy.js';
  import { AgentDraft, agentSettings } from './agent-settings.svelte.js';
  import ParticipantIcon from './ParticipantIcon.svelte';
  import AgentSettingsForm from './AgentSettingsForm.svelte';

  let { agentId, onClose }: { agentId?: string; onClose: () => void } = $props();
  const drafts = new SvelteMap<string, AgentDraft>();
  let scope = $state(untrack(() => agentId ?? ''));
  const draft = $derived(drafts.get(scope));
  const agent = $derived(directory.agents.find((entry) => entry.id === scope));
  const defaults = $derived(scope ? (drafts.get('')?.snapshot.settings ?? draft?.snapshot.defaults) : undefined);
  const scopes = $derived.by(() => {
    const all = { id: '', name: 'All Agents', handle: '', workspacePath: undefined };
    const entries = [all, ...directory.agents];
    const byName = Map.groupBy(entries, (entry) => entry.name.toLowerCase());
    return entries.map(({ id, name, handle, workspacePath }) => {
      const duplicate = handle && byName.get(name.toLowerCase())!.length > 1;
      return { id, name, workspacePath, label: duplicate ? `${name} · @${handle}` : name };
    });
  });
  const mobile = $derived(isMobileViewport());
  let fields: HTMLDivElement;
  let search = $state('');
  let overridesOnly = $state(false);
  let error = $state('');
  let saving = $state(false);
  let saved = $state(false);
  let confirmDiscard = $state(false);
  const invalid = $derived(draft && policyError(draft.settings));
  const canSave = $derived(draft?.dirty && !invalid && !saving && !confirmDiscard);

  let sequence = 0;
  function pushEditor() {
    // eslint-disable-next-line svelte/no-navigation-without-resolve -- preserve the current route and its parent dialog
    void goto(window.location.href, { shallow: true, reset: false, state: { ...page.state, agentSettings: true } });
  }
  onMount(() => {
    if (mobile && !page.state?.agentSettings) pushEditor();
    void select(scope, directory.load());
  });
  let pushed = false;
  $effect(() => {
    const wasOpen = pushed;
    pushed = !!page.state?.agentSettings;
    if (wasOpen && !pushed) {
      untrack(() => {
        requestClose();
        if (saving || confirmDiscard) pushEditor();
      });
    }
  });

  async function select(id: string, loading?: Promise<void>) {
    const request = ++sequence;
    scope = id;
    saved = false;
    error = '';
    search = '';
    overridesOnly = false;
    if (fields) fields.scrollTop = 0;
    if (drafts.has(id)) return;
    try {
      const [snapshot] = await Promise.all([agentSettings({ type: 'get_agent_settings', agentId: id || undefined }), loading]);
      if (sequence === request) drafts.set(id, new AgentDraft(snapshot, agent));
    } catch (e) {
      if (sequence === request) error = e instanceof Error ? e.message : 'Could not load Agent settings.';
    }
  }

  async function save() {
    if (!draft || !canSave) return;
    saving = true;
    error = '';
    try {
      if (draft.settingsDirty) {
        const snapshot = await agentSettings({ type: 'save_agent_settings', ...draft.saveInput() });
        const next = new AgentDraft(snapshot, agent, draft.teamEdits);
        next.icon = draft.icon;
        drafts.set(scope, next);
        if (scope) await directory.load();
      }
      if (scope && draft.icon !== undefined) {
        await directory.saveAgentIcon(scope, draft.icon ? await draft.icon.text() : null);
        draft.icon = undefined;
      }
      await draft.saveTeams([...drafts.values()]);
      saved = true;
    } catch (e) {
      error = e instanceof Error ? e.message : 'Could not save Agent settings.';
    } finally {
      saving = false;
    }
  }

  function revert() {
    if (draft) drafts.set(scope, new AgentDraft(draft.snapshot, agent));
    error = '';
    saved = false;
  }

  function close() {
    if (page.state?.agentSettings) window.history.back();
    onClose();
  }
  function requestClose() {
    if (saving) return;
    if ([...drafts.values()].some((page) => page.dirty)) confirmDiscard = true;
    else close();
  }
</script>

<Dialog.Root
  open
  onOpenChange={(open) => {
    if (!open) requestClose();
  }}
>
  <Dialog.Content
    showCloseButton={false}
    class="flex h-dvh max-h-dvh w-screen max-w-none gap-0 overflow-hidden rounded-none p-0 shadow-2xl sm:max-w-none md:h-[min(88dvh,860px)] md:w-[min(94vw,1040px)] md:rounded-2xl"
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
        event.stopPropagation();
        void save();
      }
    }}
  >
    {#if mobile}
      <Dialog.Title class="sr-only">Agent settings</Dialog.Title>
    {:else}
      <aside class="bg-sidebar flex w-56 shrink-0 flex-col border-r">
        <Dialog.Title class="px-5 pt-6 pb-4 text-base font-semibold tracking-tight">Agent settings</Dialog.Title>
        <nav class="min-h-0 [scrollbar-width:thin] overflow-y-auto overscroll-contain px-3 pb-5" aria-label="Agent settings">
          {#each scopes as { id, name, label, workspacePath }, index (id)}
            {@const page = drafts.get(id)}
            {@const count = page ? countAgentOverrides(page.settings) : directory.agentOverrideCounts[id]}
            <button
              type="button"
              class="my-0.5 flex w-full items-center gap-2.5 rounded-lg p-2.5 text-[13px] font-medium first:mb-4 hover:bg-(--link)/10 aria-pressed:bg-(--link)/10 aria-pressed:text-(--link)"
              disabled={saving}
              aria-pressed={scope === id}
              aria-label={label}
              title={workspacePath ?? name}
              onclick={() => void select(id)}
            >
              <span aria-hidden="true" class="grid size-7 shrink-0 place-items-center">
                {#if id}
                  <ParticipantIcon {id} class="size-6">
                    {#snippet fallback()}
                      <span class="grid size-7 place-items-center rounded-lg bg-current/10 text-xs font-semibold" style:color={`var(--chart-${1 + (index % 5)})`}>
                        {Array.from(name)[0]}
                      </span>
                    {/snippet}
                  </ParticipantIcon>
                {:else}
                  <Users class="size-5 text-(--link)" />
                {/if}
              </span>
              <span class="mr-auto text-left wrap-anywhere">{label}</span>
              {#if id && count}<span class="text-muted-foreground text-xs tabular-nums" title="Overrides">{count}</span>{/if}
              {#if page?.dirty}<span class="size-1.5 shrink-0 rounded-full bg-(--link)" title="Unsaved changes"></span>{/if}
            </button>
          {/each}
        </nav>
      </aside>
    {/if}
    <div class="flex min-h-0 min-w-0 flex-1 flex-col">
      <header class="flex shrink-0 flex-wrap items-center gap-2 border-b px-3 pt-[max(0.5rem,env(safe-area-inset-top))] pb-3 md:flex-nowrap md:px-6 md:pt-4 md:pb-4">
        {#if mobile}
          <select
            class="bg-background mr-auto h-11 min-w-0 truncate rounded-lg border px-2 text-base font-semibold"
            aria-label="Agent settings"
            value={scope}
            disabled={saving}
            onchange={(event) => void select(event.currentTarget.value)}
          >
            {#each scopes as { id, label } (id)}
              <option value={id}>{label}{drafts.get(id)?.dirty ? ' •' : ''}</option>
            {/each}
          </select>
        {:else}
          <h1 class="mr-auto truncate text-xl font-semibold tracking-tight">{scopes.find((entry) => entry.id === scope)?.label ?? 'Agent'}</h1>
        {/if}
        <label
          class="bg-sidebar text-muted-foreground flex w-full min-w-0 items-center gap-2 rounded-lg border px-3 focus-within:border-(--link) max-md:order-last md:w-2/5 md:shrink-0"
        >
          <Search class="size-4 shrink-0" />
          <input
            class="text-foreground h-11 min-w-0 flex-1 text-base outline-none md:h-9 md:text-sm"
            type="search"
            aria-label="Find a setting"
            placeholder="Find a setting"
            bind:value={search}
            oninput={() => (fields.scrollTop = 0)}
          />
        </label>
        <Button
          variant="outline"
          class="text-muted-foreground text-xs aria-pressed:border-current aria-pressed:bg-(--link)/10 aria-pressed:text-(--link) max-md:min-h-11"
          aria-pressed={overridesOnly}
          disabled={!draft || saving}
          onclick={() => {
            overridesOnly = !overridesOnly;
            fields.scrollTop = 0;
          }}
        >
          {scope ? 'Overrides' : 'Customized'} · {draft ? countAgentOverrides(draft.settings) : 0}
        </Button>
        <Button variant="ghost" size="icon" class="text-muted-foreground -mr-1 max-md:size-11" aria-label="Close" onclick={requestClose} disabled={saving}>
          <X class="size-5" />
        </Button>
      </header>
      <div class="@container min-h-0 flex-1 [scrollbar-width:thin] overflow-y-auto overscroll-contain px-3 pt-4 pb-7 md:px-6 md:pt-5" bind:this={fields}>
        {#if directory.error}
          <div class="mb-3 flex items-center gap-2" role="alert">
            <span class="text-destructive wrap-anywhere">{directory.error}</span>
            <Button variant="outline" onclick={() => void directory.load()}>Retry</Button>
          </div>
        {/if}
        {#if draft}
          {#key scope}
            <AgentSettingsForm {draft} {defaults} {search} {overridesOnly} {saving} {agent} />
          {/key}
        {:else if error}
          <div class="grid justify-items-center gap-3 py-8">
            <p role="alert" class="text-destructive wrap-anywhere">{error}</p>
            <Button variant="outline" onclick={() => void select(scope)}>Try again</Button>
          </div>
        {:else}
          <p role="status" class="text-muted-foreground py-8 text-center">Loading settings…</p>
        {/if}
      </div>
      <footer class="bg-sidebar flex shrink-0 items-center gap-1 border-t px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] md:gap-2 md:px-6">
        <div class="text-muted-foreground mr-auto max-h-[20dvh] min-w-0 overflow-y-auto text-xs wrap-anywhere">
          {#if draft && (invalid || error)}
            <p role="alert" class="text-destructive">{invalid || error}</p>
          {:else if draft}
            <span role="status">
              {#if draft.dirty}Unsaved changes
              {:else if saved}Saved. Model and behavior changes apply on the next Agent load.
              {:else}{scope ? 'Defaults from All Agents' : 'Defaults for every Agent'}{/if}
            </span>
          {/if}
        </div>
        <Button variant="ghost" class="max-md:min-h-11" disabled={saving || !draft?.dirty} onclick={revert}>Revert</Button>
        <Button class="min-w-16 max-md:min-h-11 md:h-9 md:min-w-20" disabled={!canSave} onclick={save}>{saving ? 'Saving…' : 'Save'}</Button>
      </footer>
    </div>
  </Dialog.Content>
</Dialog.Root>

<AlertDialog.Root bind:open={confirmDiscard}>
  <AlertDialog.Portal>
    <AlertDialog.Overlay class="fixed inset-0 z-[60] bg-black/50" />
    <AlertDialog.Content class="bg-background fixed top-1/2 left-1/2 z-[60] grid w-[min(92vw,24rem)] -translate-x-1/2 -translate-y-1/2 gap-4 rounded-xl border p-5 shadow-lg">
      <AlertDialog.Title class="text-lg font-semibold">Discard unsaved changes?</AlertDialog.Title>
      <AlertDialog.Description class="text-muted-foreground text-sm">Close Agent settings and discard all unsaved edits?</AlertDialog.Description>
      <div class="flex justify-end gap-2">
        <Button variant="outline" onclick={() => (confirmDiscard = false)}>Keep editing</Button>
        <Button variant="destructive" onclick={close}>Discard</Button>
      </div>
    </AlertDialog.Content>
  </AlertDialog.Portal>
</AlertDialog.Root>
