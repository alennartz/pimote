// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import type { ConversationFeature } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import InputBar from './InputBar.svelte';

const currentModel = { provider: 'Registered Tool', id: 'current', name: 'Current model' };
const nextModel = { provider: 'Registered Tool', id: 'next', name: 'Next model' };
let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  Element.prototype.scrollIntoView ??= () => {};
  connection.ready = true;
  sessionRegistry.addSession('root', '/workspace/root', 'root');
  sessionRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  connection.ready = false;
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  sessionRegistry.removeSession('root');
  sessionRegistry.viewedSessionId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await drainBodyScrollLockCleanup();
});

function externalSession(features: ReadonlyArray<ConversationFeature> = ['modelSelection']) {
  const session = sessionRegistry.viewed!;
  session.harnessId = 'registered-tool';
  session.harnessLabel = 'Registered Tool';
  session.features = features;
  session.model = currentModel;
  return session;
}

async function render(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(InputBar, { target });
  await tick();
  return target;
}

function modelButton(target: HTMLElement, modelName = currentModel.name) {
  return [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === modelName);
}

async function chooseNextModel(target: HTMLElement) {
  const button = modelButton(target);
  expect(button).toBeDefined();
  button!.click();
  const findOption = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === nextModel.name);
  await vi.waitFor(() => expect(findOption()).toBeDefined());
  findOption()!.click();
}

it('hides the picker when a populated model lacks model selection', async () => {
  externalSession([]);
  const target = await render();
  expect(modelButton(target)).toBeUndefined();
});

it('shows an advertised model picker before a model is selected', async () => {
  externalSession().model = null;
  const target = await render();
  expect(modelButton(target, 'No model')).toBeDefined();
});

it('changes an external model through the session settings event without requesting Pi metadata', async () => {
  externalSession();
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [currentModel, nextModel] } };
    }
    if (command.type === 'set_model') {
      sessionRegistry.handleEvent({
        type: 'session_settings_changed',
        sessionId: 'root',
        model: nextModel,
        thinkingLevel: 'off',
        availableThinkingLevels: [],
        autoCompactionEnabled: false,
      });
      return { id: 'change', success: true };
    }
    return { id: 'unexpected', success: false };
  });
  const target = await render();

  expect(target.querySelector('[title^="Thinking level:"]')).toBeNull();
  await chooseNextModel(target);
  await vi.waitFor(() => expect(modelButton(target, nextModel.name)).toBeDefined());
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_available_models', sessionId: 'root' }));
  expect(send).toHaveBeenCalledWith({ type: 'set_model', sessionId: 'root', provider: 'Registered Tool', modelId: nextModel.id });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'get_session_meta' }));
});

it.each(['server error', 'connection error'])('shows an external change failure from a %s and retains the current model', async (failure) => {
  externalSession();
  const error = failure === 'server error' ? 'The harness rejected the model' : 'Not connected';
  vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [nextModel] } };
    }
    if (failure === 'connection error') {
      throw new Error(error);
    }
    return { id: 'change', success: false, error };
  });
  const target = await render();

  await chooseNextModel(target);
  await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent?.trim()).toBe(error));
  expect(modelButton(target)).toBeDefined();
});

it.each([false, true])('uses configureWhileRunning to enable model selection while streaming (%s)', async (configurable) => {
  externalSession(configurable ? ['modelSelection', 'configureWhileRunning'] : ['modelSelection']).isStreaming = true;
  const target = await render();
  expect(modelButton(target)?.disabled).toBe(!configurable);
});

it.each([false, true])('uses configureWhileRunning to enable thinking selection while streaming (%s)', async (configurable) => {
  const session = externalSession(configurable ? ['thinkingLevel', 'configureWhileRunning'] : ['thinkingLevel']);
  session.isStreaming = true;
  session.thinkingLevel = 'focused';
  session.availableThinkingLevels = ['focused', 'deep-review'];
  const target = await render();
  const picker = [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Focused');
  expect(picker?.disabled).toBe(!configurable);
});

it.each([false, true])('reports the result of setting an advertised thinking level (%s)', async (success) => {
  const session = externalSession(['thinkingLevel']);
  session.thinkingLevel = 'focused';
  session.availableThinkingLevels = ['focused', 'deep-review'];
  const error = 'The harness rejected the thinking level';
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValue(success ? { id: 'set', success: true, data: { thinkingLevel: 'deep-review' } } : { id: 'set', success: false, error });
  const target = await render();

  target.querySelector<HTMLButtonElement>('[title="Thinking level: focused"]')!.click();
  const nextLevel = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent?.trim() === 'Deep-review');
  await vi.waitFor(() => expect(nextLevel()).toBeDefined());
  nextLevel()!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'set_thinking_level', sessionId: 'root', level: 'deep-review' }));

  if (success) {
    await vi.waitFor(() => expect(target.querySelector('[title="Thinking level: deep-review"]')).not.toBeNull());
  } else {
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent?.trim()).toBe(error));
    expect(target.querySelector('[title="Thinking level: focused"]')).not.toBeNull();
  }
});

it('keeps Pi thinking and model controls, and refreshes metadata after changing models', async () => {
  const session = sessionRegistry.viewed!;
  session.isStreaming = true;
  const piModel = { ...currentModel, provider: 'anthropic' };
  const piNextModel = { ...nextModel, provider: 'anthropic' };
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [piNextModel] } };
    }
    if (command.type === 'set_model') {
      return { id: 'change', success: true, data: { model: piNextModel } };
    }
    return { id: 'meta', success: true };
  });
  const target = await render();
  expect(modelButton(target, 'No model')?.disabled).toBe(false);
  expect(target.querySelector('[title^="Thinking level:"]')).not.toBeNull();
  session.model = piModel;
  await tick();

  await chooseNextModel(target);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_session_meta', sessionId: 'root' })));
  expect(send).toHaveBeenCalledWith({ type: 'set_model', sessionId: 'root', provider: 'anthropic', modelId: piNextModel.id });
  expect(modelButton(target, piNextModel.name)).toBeDefined();
});

it('switches harness directly without a modal when picking another harness model on an empty draft', async () => {
  const session = sessionRegistry.viewed!;
  session.transcriptLoaded = true;
  session.harnessId = 'pi';
  session.harnessLabel = 'Pi';
  session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
  serverCapabilities.handleEvent({
    type: 'server_capabilities',
    voice: false,
    tagSnippets: [],
    harnesses: [
      { id: 'pi', label: 'Pi', icon: 'pi', default: true, models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] },
      { id: 'claude', label: 'Claude', icon: 'claude', models: [{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] },
    ],
  });
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] } };
    }
    if (command.type === 'switch_harness') {
      return {
        id: 'switch',
        success: true,
        data: {
          sessionId: 'root',
          harnessId: 'claude',
          harnessLabel: 'Claude',
          model: { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        },
      };
    }
    return { id: 'ack', success: true };
  });

  const target = await render();
  modelButton(target, 'Claude Sonnet 4')!.click();
  const findClaude = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Claude Opus 4.6');
  await vi.waitFor(() => expect(findClaude()).toBeDefined());
  findClaude()!.click();

  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({
      type: 'switch_harness',
      sessionId: 'root',
      harnessId: 'claude',
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
    }),
  );
  await vi.waitFor(() => expect(session.harnessId).toBe('claude'));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(session.harnessLabel).toBe('Claude');
  expect(session.model?.id).toBe('claude-opus-4-6');
});

it('opens SwitchHarnessDialog with compaction prompt when switching harness on a non-empty conversation', async () => {
  const session = sessionRegistry.viewed!;
  session.harnessId = 'pi';
  session.harnessLabel = 'Pi';
  session.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
  session.messages = [{ role: 'user', content: [{ type: 'text', text: 'Existing work' }] }];
  session.messageKeys = ['m1'];
  serverCapabilities.handleEvent({
    type: 'server_capabilities',
    voice: false,
    tagSnippets: [],
    harnesses: [
      { id: 'pi', label: 'Pi', icon: 'pi', default: true, models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] },
      { id: 'claude', label: 'Claude', icon: 'claude', models: [{ provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' }] },
    ],
  });
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [{ provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' }] } };
    }
    if (command.type === 'switch_harness') {
      return {
        id: 'switch',
        success: true,
        data: {
          sessionId: 'root',
          harnessId: 'claude',
          harnessLabel: 'Claude',
          model: { provider: 'anthropic', id: 'claude-opus-4-6', name: 'Claude Opus 4.6' },
        },
      };
    }
    return { id: 'ack', success: true };
  });

  const target = await render();
  modelButton(target, 'Claude Sonnet 4')!.click();
  const findClaude = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === 'Claude Opus 4.6');
  await vi.waitFor(() => expect(findClaude()).toBeDefined());
  findClaude()!.click();

  await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).not.toBeNull());
  const dialog = document.body.querySelector('[role="dialog"]')!;
  expect(dialog.textContent).toContain('Switch to Claude');
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'switch_harness' }));

  const promptTextarea = dialog.querySelector('textarea')!;
  promptTextarea.value = 'Focus on open PR tasks';
  promptTextarea.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();

  const confirm = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Switch & compact')!;
  confirm.click();

  await vi.waitFor(() =>
    expect(send).toHaveBeenCalledWith({
      type: 'switch_harness',
      sessionId: 'root',
      harnessId: 'claude',
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
      compactionPrompt: 'Focus on open PR tasks',
    }),
  );
  await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
});
