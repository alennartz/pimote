// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { AgentSettingsSnapshot, ConversationMember, SaveAgentSettings, TeamInfo } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import AgentSettings from './AgentSettings.svelte';

const mobile = vi.hoisted(() => vi.fn(() => false));
vi.mock('#lib/mobile-viewport.svelte.js', () => ({ isMobileViewport: mobile }));

const ada: ConversationMember = { kind: 'agent', id: 'agent-ada', name: 'Ada', handle: 'ada' };
const manager: ConversationMember = { kind: 'agent', id: 'agent-manager', name: 'Manager', handle: 'manager', workspacePath: '/manager' };
const otherManager: ConversationMember = { ...manager, id: 'agent-team-manager', handle: 'manager-2', workspacePath: '/agents/team-manager' };
const sam: ConversationMember = { kind: 'human', id: 'sam', name: 'Sam', handle: 'sam' };
let app: ReturnType<typeof mount>;

afterEach(async () => {
  await unmount(app);
  await drainBodyScrollLockCleanup();
  vi.restoreAllMocks();
  mobile.mockReturnValue(false);
});

function button(name: string) {
  const action = [...document.querySelectorAll('button')].find((el) => (el.getAttribute('aria-label') ?? el.textContent.trim()) === name);
  if (!action) {
    throw new Error(`Missing button: ${name}`);
  }
  return action;
}

async function click(name: string) {
  button(name).click();
  await tick();
}

function field(name: string) {
  const control = [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('input,textarea')].find((el) =>
    (el.getAttribute('aria-label') ?? el.labels?.[0]?.textContent.trim())?.startsWith(name),
  );
  if (!control) {
    throw new Error(`Missing field: ${name}`);
  }
  return control;
}

async function fill(name: string, value: string) {
  const el = field(name);
  el.value = value;
  el.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
}

async function open(agentId?: string) {
  const writes: Array<SaveAgentSettings> = [];
  const onClose = vi.fn();
  let team: TeamInfo = { id: 'team-1', name: 'Design', workspacePath: 'team:1', workspaces: ['**/ui-*'], members: [sam, manager], revision: 3 };
  let failTeam = true;
  const defaults = { skills: ['~/shared'] };
  const base: AgentSettingsSnapshot = { defaults, revision: 'v1', settings: defaults, models: [], braveAvailable: true };
  const snapshots = new Map<string, AgentSettingsSnapshot>([
    ['', base],
    [ada.id, { ...base, agentId: ada.id, settings: { extensions: ['old.ts'], memory: { dreamEnabled: false } }, soul: 'Review designs.', requiresApproval: true }],
    [manager.id, { ...base, agentId: manager.id, settings: {}, manager: true, soul: 'Manage.' }],
    [otherManager.id, { ...base, agentId: otherManager.id, settings: { skills: ['local'] }, requiresApproval: true }],
  ]);
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    const response = { id: 'request', success: true };
    switch (command.type) {
      case 'conversation_directory':
        return { ...response, data: { agents: [manager, otherManager, ada], teams: [team], humans: [sam], members: [], affinity: [] } };
      case 'get_agent_settings':
        return { ...response, data: snapshots.get(command.agentId ?? '') };
      case 'save_agent_settings': {
        writes.push(command);
        const previous = snapshots.get(command.agentId ?? '')!;
        const data = {
          ...previous,
          settings: command.settings,
          revision: previous.revision + 'x',
          soul: command.soul,
          requiresApproval: previous.requiresApproval && !command.approveExtras,
        };
        snapshots.set(command.agentId ?? '', data);
        return { ...response, data };
      }
      case 'save_team':
        if (failTeam) {
          failTeam = false;
          return { id: 'request', success: false, error: 'Could not save Design' };
        }
        team = { ...team, members: command.members, revision: team.revision + 1 };
        return { ...response, data: team };
      default:
        throw new Error(command.type);
    }
  });
  app = mount(AgentSettings, { target: document.body, props: { agentId, onClose } });
  await vi.waitFor(() => expect(button('Allow subagents')).toBeDefined());
  return { writes, onClose };
}

it('keeps drafts across scopes and filters, saves only the current profile, and retries only the failed roster change', async () => {
  const { writes, onClose } = await open();
  await click('Allow subagents');
  await click('Ada');
  await vi.waitFor(() => expect(field('Name').value).toBe('Ada'));
  expect(button('Allow subagents').getAttribute('aria-checked')).toBe('true');
  await fill('Name', ' Ada Lovelace ');
  await fill('Description', 'UI reviewer');
  await fill('Workspace affinity', ' **/app\n**/app\n~/design');
  field('Design').click();
  await fill('Find a setting', 'SOUL');
  await fill('SOUL.md', 'Review interactions.');
  await fill('Find a setting', '');
  await click('Overrides · 1');
  expect(button('Dream while idle').getAttribute('aria-checked')).toBe('false');
  expect(document.querySelector('textarea')).toBeNull();
  await click('Save');
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain('Could not save Design'));
  expect(writes).toMatchObject([
    {
      agentId: ada.id,
      revision: 'v1',
      settings: { name: 'Ada Lovelace', description: 'UI reviewer', workspaces: ['**/app', '~/design'], extensions: ['old.ts'], memory: { dreamEnabled: false } },
      soul: 'Review interactions.',
      approveExtras: false,
    },
  ]);
  await click('Save');
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain('Saved'));
  expect(writes).toHaveLength(1);
  expect(connection.send).toHaveBeenCalledWith({ type: 'save_team', teamId: 'team-1', revision: 3, members: [sam, manager, ada], workspaces: ['**/ui-*'], name: 'Design' });
  await click('Close');
  await vi.waitFor(() => expect(document.querySelector('[role="alertdialog"]')).not.toBeNull());
  await click('Keep editing');
  expect(onClose).not.toHaveBeenCalled();
  await click('All Agents');
  expect(button('Allow subagents').getAttribute('aria-checked')).toBe('false');
  await click('Revert');
  expect(button('Allow subagents').getAttribute('aria-checked')).toBe('true');
  await click('Close');
  expect(onClose).toHaveBeenCalledOnce();
});

it('keeps shared paths separate from local additions and only approves existing untrusted extras explicitly', async () => {
  const { writes } = await open(ada.id);
  field('Approve all').click();
  await tick();
  await click('Save');
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain('Saved'));
  expect(writes[0]).toMatchObject({ agentId: ada.id, approveExtras: true, settings: { extensions: ['old.ts'] } });
  await fill('Find a setting', 'trusted');
  expect(document.querySelector('pre')?.textContent).toBe('~/shared');
  await fill('Skill paths', 'tools/skills');
  await fill('Extension paths', 'tools/review.ts');
  await fill('MCP servers', '[1]');
  await click('Save');
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('JSON object');
  expect(writes).toHaveLength(1);
  await fill('MCP servers', '{"issues":{"command":"issues"}}');
  await click('Save');
  expect(writes[1]).toMatchObject({
    agentId: ada.id,
    revision: 'v1x',
    approveExtras: true,
    settings: { skills: ['tools/skills'], extensions: ['tools/review.ts'], mcpServers: { issues: { command: 'issues' } } },
  });
});

it('does not silently approve an existing extension when editing another field but allows removing all untrusted additions', async () => {
  const { writes } = await open(ada.id);
  await fill('Find a setting', 'Skill paths');
  await fill('Skill paths', 'tools/skills');
  await click('Save');
  expect(writes).toHaveLength(0);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain('approve all additions');
  expect(field('Extension paths').value).toBe('old.ts');
  await fill('Extension paths', '');
  await fill('Skill paths', '');
  await click('Save');
  await vi.waitFor(() => expect(writes).toHaveLength(1));
  expect(writes[0].approveExtras).toBe(false);
  expect(writes[0].settings).toEqual({ memory: { dreamEnabled: false } });
});

it('distinguishes Agents with the same name and shows the selected home before approving additions', async () => {
  await open();
  await click('Manager · @manager-2');
  await vi.waitFor(() => expect(field('Name').readOnly).toBe(false));
  expect(field('Approve all').closest('section')?.textContent).toContain('/agents/team-manager');
});

it('keeps everyday controls visible and finds advanced edits without expanding the whole form', async () => {
  await open(manager.id);
  expect(button('Advanced').getAttribute('aria-expanded')).toBe('false');
  expect(button('Change icon')).toBeDefined();
  expect(button('Long-term memory')).toBeDefined();
  expect(document.body.textContent).toContain('Chat model');
  expect(document.body.textContent).not.toContain('Maximum width');
  await click('Advanced');
  await fill('Maximum width', '3');
  await click('Advanced');
  await fill('Find a setting', 'Maximum width');
  expect(field('Maximum width').value).toBe('3');
  await fill('Find a setting', '');
  expect(document.body.textContent).not.toContain('Maximum width');
  await click('Overrides · 1');
  expect(field('Maximum width').value).toBe('3');
});

it('updates inherited values on mobile after saving All Agents and keeps Manager’s name fixed', async () => {
  mobile.mockReturnValue(true);
  const { writes } = await open(manager.id);
  expect(field('Name').readOnly).toBe(true);
  const select = document.querySelector<HTMLSelectElement>('select[aria-label="Agent settings"]')!;
  expect(select.selectedOptions[0].textContent).toContain('@manager');
  select.value = '';
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await vi.waitFor(() => expect(button('Customized · 0').disabled).toBe(false));
  await click('Allow subagents');
  await click('Advanced');
  await fill('Skill paths', '/shared/skills');
  await click('Save');
  await vi.waitFor(() => expect(document.querySelector('[role="status"]')?.textContent).toContain('Saved'));
  expect(writes[0].settings).toEqual({ subagents: { enabled: false }, skills: ['/shared/skills'] });
  select.value = manager.id;
  select.dispatchEvent(new Event('change', { bubbles: true }));
  await tick();
  expect(button('Allow subagents').getAttribute('aria-checked')).toBe('false');
  await click('Advanced');
  expect(document.querySelector('pre')?.textContent).toBe('/shared/skills');
});
