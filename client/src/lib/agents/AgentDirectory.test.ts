// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ConversationMember, TeamInfo } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { conversationDirectory } from '#lib/stores/conversation-directory.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { workspaceStore } from '#lib/stores/workspace-store.svelte.js';
import { userIdentity } from '#lib/stores/user-identity.svelte.js';
import { homeNavigation, showWorkspaces } from '#lib/home/navigation.svelte.js';
import { desktopPanes } from '#lib/desktop-panes.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import GlobalLauncher from '#lib/components/GlobalLauncher.svelte';
import { launchWorkspace } from '#lib/launcher/rotation-launcher.js';
import RotationRail from '#lib/components/RotationRail.svelte';
import Message from '#lib/components/Message.svelte';
import StatusBar from '#lib/components/StatusBar.svelte';
import MobileConversationHeading from '#lib/components/MobileConversationHeading.svelte';
import ConversationActions from '#lib/components/ConversationActions.svelte';
import Home from '../../routes/+page.svelte';
import ConversationDialogs from './ConversationDialogs.svelte';

const mobile = vi.hoisted(() => vi.fn(() => false));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: mobile }));

const ada: ConversationMember = { kind: 'agent', id: 'agent-ada', name: 'Ada', handle: 'ada', workspacePath: '/agents/ada', description: 'Interaction design' };
const me: ConversationMember = { kind: 'human', id: userIdentity.connectionName, name: 'Me', handle: 'me' };
const sam: ConversationMember = { kind: 'human', id: 'Sam', name: 'Sam', handle: 'sam' };
const team: TeamInfo = {
  revision: 1,
  id: 'team-154e9122-3fac-4b0a-97da-3ba94c5525db',
  name: 'Launch',
  members: [me, ada],
  workspaces: ['**/app'],
  workspacePath: 'team:154e9122-3fac-4b0a-97da-3ba94c5525db',
};
const mounted: Array<ReturnType<typeof mount>> = [];

function button(name: string) {
  const action = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => !el.closest('[aria-hidden=true]') && (el.getAttribute('aria-label') === name || el.textContent?.trim() === name),
  );
  if (!action) {
    throw new Error(`Missing action: ${name}`);
  }
  return action;
}
async function click(name: string) {
  button(name).click();
  await tick();
}
async function fill(selector: string, value: string) {
  const field = document.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  field.value = value;
  field.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  return field;
}

beforeEach(async () => {
  mobile.mockReturnValue(false);
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  Element.prototype.scrollIntoView ??= () => {};
  desktopPanes.showLeft();
  workspaceStore.roots = ['/agents'];
  connection.serverId = 'local';
  let icon: string | null = null;
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    const response = { id: 'request', success: true };
    switch (command.type) {
      case 'conversation_directory':
        return { ...response, data: { agents: [ada], teams: [team], humans: [me, sam], members: [], affinity: [], agentIcons: icon ? { [ada.id]: 'revision' } : {} } };
      case 'get_agent_settings':
      case 'save_agent_settings':
        return {
          ...response,
          data: { agentId: ada.id, settings: command.type === 'save_agent_settings' ? command.settings : {}, defaults: {}, revision: 'v1', models: [], soul: 'Review designs.' },
        };
      case 'save_agent_icon':
        icon = command.svg;
        return response;
      case 'get_agent_icon':
        return { ...response, data: btoa(icon ?? '') };
      case 'list_workspace_parents':
        return { ...response, data: { paths: ['/agents'] } };
      case 'save_team':
        return { ...response, data: { ...team, name: command.name, members: command.members, workspaces: command.workspaces } };
      case 'open_conversation':
        return { ...response, data: { conversationId: command.conversationId ?? 'local~' + ada.id, workspacePath: command.workspacePath } };
      default:
        return response;
    }
  });
  await conversationDirectory.load();
  mounted.push(mount(ConversationDialogs, { target: document.body }));
});

afterEach(async () => {
  for (const app of mounted.splice(0)) {
    await unmount(app);
  }
  for (const id of Object.keys(conversationRegistry.conversations)) {
    conversationRegistry.removeConversation(id);
    connection.removeSubscribedConversation(id);
  }
  connection.serverId = undefined;
  conversationRegistry.viewedConversationId = null;
  homeNavigation.agents = false;
  homeNavigation.dialog = undefined;
  homeNavigation.target = undefined;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await drainBodyScrollLockCleanup();
});

async function browse(isMobile = false) {
  mobile.mockReturnValue(isMobile);
  mounted.push(mount(isMobile ? Home : RotationRail, { target: document.body }));
  await tick();
  await click('Agents');
}

it.each([true, false])('opens a team from a roster search without creating a workspace (mobile: %s)', async (isMobile) => {
  await browse(isMobile);
  showWorkspaces({ kind: 'search' });
  await tick();
  await tick();
  const search = await fill('[aria-label="Search agents"]', '@ada');
  expect(document.activeElement).toBe(search);
  expect(button('Settings for Ada')).toBeDefined();
  expect(button('Manage Launch')).toBeDefined();
  await fill('[aria-label="Search agents"]', '@me');
  expect(document.querySelector('[aria-label="Settings for Ada"]')).toBeNull();
  for (const key of ['ArrowDown', 'Enter']) {
    search.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  }
  await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('local~' + team.id));
  expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', conversationId: 'local~' + team.id, workspacePath: team.workspacePath });
});

it('finds a direct conversation and the agent’s teams in the launcher by name', async () => {
  const transport = { search: async () => ({ workspaces: [], conversations: [] }) };
  mounted.push(mount(GlobalLauncher, { target: document.body, props: { transport, debounceMs: 0, getCommands: () => [] } }));
  await tick();
  launchWorkspace({ view: 'global' });
  await tick();
  await fill('[role=combobox]', 'Ada');
  await vi.waitFor(() => expect(document.querySelector('[role=listbox]')?.getAttribute('aria-busy')).toBe('false'));
  const hits = document.querySelectorAll<HTMLButtonElement>('[role=option]');
  expect(hits).toHaveLength(2);
  expect(hits[0].textContent).toContain('Interaction design');
  expect(hits[1].textContent).toContain('Launch');
  hits[0].click();
  await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('local~' + ada.id));
  expect(connection.send).toHaveBeenCalledWith({ type: 'open_conversation', workspacePath: ada.workspacePath });
});

it('keeps an unavailable team member when changing workspace affinity', async () => {
  conversationDirectory.agents = [];
  await browse();
  await click('Manage Launch');
  await click('Edit workspace affinity');
  await fill('textarea', '**/releases');
  await click('Save');
  await vi.waitFor(() =>
    expect(connection.send).toHaveBeenCalledWith({
      type: 'save_team',
      teamId: team.id,
      revision: team.revision,
      name: 'Launch',
      members: team.members,
      workspaces: ['**/releases'],
    }),
  );
});

it('keeps the revision that the user actually edited across a directory refresh', async () => {
  await browse();
  await click('Manage Launch');
  await click('Edit workspace affinity');
  await fill('textarea', '**/releases');
  conversationDirectory.teams = [{ ...team, revision: team.revision + 1, members: [me] }];
  await tick();
  await click('Save');
  expect(connection.send).toHaveBeenCalledWith(expect.objectContaining({ type: 'save_team', teamId: team.id, revision: team.revision }));
});

it('creates a team with humans, agents and workspace affinity, then opens its board', async () => {
  await browse();
  await click('New team');
  await fill('[role=dialog] input[required]', 'Launch');
  for (const name of ['Sam', 'Ada']) {
    document.querySelector<HTMLInputElement>(`input[aria-label="${name}"]`)!.click();
  }
  await fill('textarea', '**/app\n  ~/src/*  \n');
  await click('Create team');
  await vi.waitFor(() => expect(connection.send).toHaveBeenCalledWith({ type: 'save_team', name: 'Launch', members: [me, sam, ada], workspaces: ['**/app', '~/src/*'] }));
  await vi.waitFor(() => expect(conversationRegistry.viewedConversationId).toBe('local~' + team.id));
});

it.each([true, false])('opens agent settings from the active title instead of renaming a workspace conversation (mobile: %s)', async (isMobile) => {
  const id = 'local~' + ada.id;
  conversationRegistry.addConversation(id, '/agents/ada', 'Ada');
  conversationRegistry.switchTo(id);
  conversationRegistry.viewed!.durable = true;
  mounted.push(mount(isMobile ? MobileConversationHeading : StatusBar, { target: document.body }));
  await tick();
  await click('Manage Ada');
  await vi.waitFor(() => expect(button('Change icon')).toBeDefined());
  expect(document.querySelector<HTMLInputElement>('[role=dialog] input[required]')?.value).toBe('Ada');
});

it.each([true, false])('previews, saves and resets the shared icon in Agent settings (mobile: %s)', async (isMobile) => {
  await browse(isMobile);
  const messages = document.createElement('div');
  document.body.append(messages);
  mounted.push(
    mount(Message, { target: messages, props: { message: { role: 'assistant', author: ada, content: [{ type: 'text', text: 'Ready' }] } } }),
    mount(Message, { target: messages, props: { conversationId: 'remote~chat', message: { role: 'assistant', author: ada, content: [{ type: 'text', text: 'Other host' }] } } }),
    mount(Message, { target: messages, props: { message: { role: 'user', content: [{ type: 'text', text: '@ada check' }] }, members: [ada] } }),
  );
  await click('Settings for Ada');
  const input = await vi.waitUntil(() => document.querySelector<HTMLInputElement>('[role=dialog] input[type=file]'));
  const pick = vi.spyOn(input, 'click');
  await click('Change icon');
  expect(pick).toHaveBeenCalledOnce();
  expect(input.accept).toBe('');
  function selectFile(file: File) {
    Object.defineProperty(input, 'files', { value: [file], configurable: true });
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }
  selectFile(new File(['not an icon'], 'notes.txt', { type: 'text/plain' }));
  await tick();
  expect(document.querySelector('[role=dialog] [role=alert]')?.textContent).toContain('SVG');
  expect(button('Save').disabled).toBe(true);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg"><circle id="custom-icon" r="10"/></svg>';
  selectFile(new File([svg], 'icon.svg', { type: 'application/octet-stream' }));
  await vi.waitFor(() => expect(document.querySelector('[role=dialog] img[alt="New icon"]')).toBeTruthy());
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'save_agent_icon' }));
  await click('Save');
  const icon = `img[src="data:image/svg+xml;base64,${btoa(svg)}"]`;
  await vi.waitFor(() => expect(messages.querySelectorAll(icon)).toHaveLength(2));
  expect(document.querySelector(`[data-home-result] ${icon}`)).toBeTruthy();
  expect(document.querySelector(`[role=dialog] ${icon}`)).toBeTruthy();
  expect(document.querySelector('#custom-icon')).toBeNull();
  expect(vi.mocked(connection.send).mock.calls.filter(([command]) => command.type === 'get_agent_icon')).toHaveLength(1);
  await click('Reset to default');
  await click('Revert');
  expect(button('Save').disabled).toBe(true);
  await click('Reset to default');
  await click('Save');
  await vi.waitFor(() => expect(document.querySelector(icon)).toBeNull());
  expect(messages.textContent).toContain('@ada check');
});

it('scopes author and inline icons to the conversation origin even when names and Agent IDs collide', async ({ onTestFinished }) => {
  connection.ready = true;
  onTestFinished(() => {
    connection.ready = false;
  });
  const response = { id: 'request', success: true };
  const localIcon = btoa('<svg xmlns="http://www.w3.org/2000/svg"><text>Local</text></svg>');
  const originAgent = btoa('<svg xmlns="http://www.w3.org/2000/svg"><text>Origin agent</text></svg>');
  const originUser = btoa('<svg xmlns="http://www.w3.org/2000/svg"><text>Origin user</text></svg>');
  const remoteId = 'remote~chat';
  let cleared = false;
  const events = vi.spyOn(connection, 'onEvent');
  const send = vi.mocked(connection.send).mockImplementation(async (command) => {
    const origin = command.conversationId === remoteId;
    if (command.type === 'conversation_directory') {
      const revision = origin ? 'origin' : 'local';
      return {
        ...response,
        data: {
          ...(origin && { projectedUser: sam.id }),
          agents: origin ? [] : [ada],
          teams: [],
          humans: [],
          members: [ada, sam],
          affinity: [],
          agentIcons: { [ada.id]: revision + 'agent' },
          userIcons: origin && cleared ? {} : { [sam.id]: revision + 'user' },
        },
      };
    }
    if (command.type === 'get_agent_icon' || command.type === 'get_user_icon') {
      return { ...response, data: !origin ? localIcon : command.type === 'get_agent_icon' ? originAgent : originUser };
    }
    return response;
  });
  await conversationDirectory.load('local~chat');
  const render = (conversationId: string) => {
    const target = document.createElement('div');
    document.body.append(target);
    const members = [ada, sam];
    mounted.push(
      mount(Message, { target, props: { conversationId, members, message: { role: 'assistant', author: ada, content: [{ type: 'text', text: '@sam check' }] } } }),
      mount(Message, { target, props: { conversationId, members, message: { role: 'user', author: sam, content: [{ type: 'text', text: '@ada thanks' }] } } }),
    );
    return target;
  };
  const local = render('local~chat');
  const remote = render(remoteId);
  await vi.waitFor(() => {
    expect(remote.querySelectorAll(`img[src="data:image/svg+xml;base64,${originAgent}"]`)).toHaveLength(2);
    expect(remote.querySelectorAll(`img[src="data:image/svg+xml;base64,${originUser}"]`)).toHaveLength(2);
    expect(local.querySelectorAll(`img[src="data:image/svg+xml;base64,${localIcon}"]`)).toHaveLength(4);
  });
  expect(send.mock.calls.filter(([command]) => command.type === 'conversation_directory' && command.conversationId === remoteId)).toHaveLength(1);
  cleared = true;
  for (const [notify] of events.mock.calls) {
    notify({ type: 'conversations_changed', origin: 'remote' });
  }
  await vi.waitFor(() => expect(remote.querySelectorAll('img')).toHaveLength(2));
  expect(remote.querySelector('mark[title="Sam"] svg')).not.toBeNull();
  expect(local.querySelectorAll('img')).toHaveLength(4);
  expect(conversationDirectory.conversationId).toBe('local~chat');
});

it('removes only a guest from a coding conversation after confirmation', async () => {
  const id = 'local~coding-chat';
  conversationRegistry.addConversation(id, '/project', 'Project');
  conversationRegistry.switchTo(id);
  conversationDirectory.conversationId = id;
  conversationDirectory.members = [me, { kind: 'coding', handle: 'coding', name: 'Coding agent', id: 'coding-chat' }, ada];
  mounted.push(mount(ConversationActions, { target: document.body, props: { onClose: vi.fn(), desktop: true } }));
  await tick();
  expect(document.querySelectorAll('[aria-label^="Remove "]')).toHaveLength(1);
  await click('Remove Ada from chat');
  await click('Cancel');
  expect(connection.send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'remove_guest' }));
  await click('Remove Ada from chat');
  await click('Remove');
  expect(connection.send).toHaveBeenCalledWith({ type: 'remove_guest', conversationId: id, agentId: ada.id });
  await vi.waitFor(() => expect(document.body.textContent).not.toContain('@ada'));
});

it('edits membership in place from conversation actions', async () => {
  const id = 'local~' + team.id;
  conversationRegistry.addConversation(id, team.workspacePath, team.name);
  conversationRegistry.switchTo(id);
  const onClose = vi.fn();
  mounted.push(mount(ConversationActions, { target: document.body, props: { onClose, desktop: true } }));
  await tick();
  expect(document.body.textContent).toContain('@ada');
  expect(document.querySelector('[aria-label="Remove Ada from chat"]')).toBeNull();
  await click('Manage Launch');
  expect(onClose).toHaveBeenCalledOnce();
  await click('Edit members');
  document.querySelector<HTMLInputElement>('input[aria-label="Ada"]')!.click();
  document.querySelector<HTMLInputElement>('input[aria-label="Sam"]')!.click();
  await tick();
  await click('Save');
  await vi.waitFor(() =>
    expect(connection.send).toHaveBeenCalledWith({ type: 'save_team', teamId: team.id, revision: team.revision, name: 'Launch', members: [me, sam], workspaces: ['**/app'] }),
  );
});

it('opens the dedicated Agent wizard and provides Agent settings without a workspace row', async () => {
  await browse();
  await click('New agent');
  await vi.waitFor(() => expect(button('Next')).toBeDefined());
  await click('Close');
  await click('Settings for Ada');
  await vi.waitFor(() => expect(button('Change icon')).toBeDefined());
  const workspace = [...document.querySelectorAll('label')].find((label) => label.textContent.trim() === 'Workspace affinity')!;
  await fill(`textarea[id="${workspace.htmlFor}"]`, '**/docs');
  const instructions = [...document.querySelectorAll('summary')].find((item) => item.textContent.includes('Instructions'))!;
  instructions.click();
  await fill('textarea[aria-label="SOUL.md"]', 'Review docs.');
  await click('Save');
  expect(connection.send).toHaveBeenCalledWith(
    expect.objectContaining({ type: 'save_agent_settings', agentId: ada.id, settings: { workspaces: ['**/docs'] }, soul: 'Review docs.' }),
  );
});
