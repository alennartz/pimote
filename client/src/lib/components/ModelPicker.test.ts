// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { AGENT_CONVERSATION_FEATURES } from '@pimote/shared';
import type { ConversationFeature } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { serverCapabilities } from '#lib/stores/server-capabilities.svelte.js';
import { conversationRegistry } from '#lib/stores/conversation-registry.svelte.js';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import InputBar from './InputBar.svelte';

const currentModel = { provider: 'Registered Tool', id: 'current', name: 'Current model' };
const nextModel = { provider: 'Registered Tool', id: 'next', name: 'Next model' };
let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: false }));
  Element.prototype.scrollIntoView ??= () => {};
  connection.ready = true;
  conversationRegistry.addConversation('root', '/workspace/root', 'root');
  conversationRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  connection.ready = false;
  serverCapabilities.handleEvent({ type: 'server_capabilities', voice: false, tagSnippets: [] });
  conversationRegistry.removeConversation('root');
  conversationRegistry.viewedConversationId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  await drainBodyScrollLockCleanup();
});

function externalConversation(features: ReadonlyArray<ConversationFeature> = ['modelSelection']) {
  const conversation = conversationRegistry.viewed!;
  conversation.harnessId = 'registered-tool';
  conversation.harnessLabel = 'Registered Tool';
  conversation.features = features;
  conversation.model = currentModel;
  return conversation;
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

async function openModelOptions(target: HTMLElement) {
  const button = modelButton(target);
  expect(button).toBeDefined();
  button!.click();
  const findOption = () => [...document.body.querySelectorAll<HTMLElement>('[role="menuitem"]')].find((item) => item.textContent?.trim() === nextModel.name);
  await vi.waitFor(() => expect(findOption()).toBeDefined());
  return findOption()!;
}

async function chooseNextModel(target: HTMLElement) {
  (await openModelOptions(target)).click();
}

it('hides the picker when a populated model lacks model selection', async () => {
  externalConversation([]);
  const target = await render();
  expect(modelButton(target)).toBeUndefined();
});

it('shows an advertised model picker before a model is selected', async () => {
  externalConversation().model = null;
  const target = await render();
  expect(modelButton(target, 'No model')).toBeDefined();
});

it('changes an external model through the conversation settings event without requesting Pi metadata', async () => {
  externalConversation();
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [currentModel, nextModel] } };
    }
    if (command.type === 'set_model') {
      conversationRegistry.handleEvent({
        type: 'conversation_settings_changed',
        conversationId: 'root',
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
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_available_models', conversationId: 'root' }));
  expect(send).toHaveBeenCalledWith({ type: 'set_model', conversationId: 'root', provider: 'Registered Tool', modelId: nextModel.id });
  expect(send).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'get_conversation_meta' }));
});

it.each(['server error', 'connection error'])('shows an external change failure from a %s and retains the current model', async (failure) => {
  externalConversation();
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
  externalConversation(configurable ? ['modelSelection', 'configureWhileRunning'] : ['modelSelection']).isStreaming = true;
  const target = await render();
  expect(modelButton(target)?.disabled).toBe(!configurable);
});

it.each([false, true])('uses configureWhileRunning to enable thinking selection while streaming (%s)', async (configurable) => {
  const conversation = externalConversation(configurable ? ['thinkingLevel', 'configureWhileRunning'] : ['thinkingLevel']);
  conversation.isStreaming = true;
  conversation.thinkingLevel = 'focused';
  conversation.availableThinkingLevels = ['focused', 'deep-review'];
  const target = await render();
  const picker = [...target.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Focused');
  expect(picker?.disabled).toBe(!configurable);
});

it.each([false, true])('reports the result of setting an advertised thinking level (%s)', async (success) => {
  const conversation = externalConversation(['thinkingLevel']);
  conversation.thinkingLevel = 'focused';
  conversation.availableThinkingLevels = ['focused', 'deep-review'];
  const error = 'The harness rejected the thinking level';
  const send = vi
    .spyOn(connection, 'send')
    .mockResolvedValue(success ? { id: 'set', success: true, data: { thinkingLevel: 'deep-review' } } : { id: 'set', success: false, error });
  const target = await render();

  target.querySelector<HTMLButtonElement>('[title="Thinking level: focused"]')!.click();
  const nextLevel = () => [...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent?.trim() === 'Deep-review');
  await vi.waitFor(() => expect(nextLevel()).toBeDefined());
  nextLevel()!.click();
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith({ type: 'set_thinking_level', conversationId: 'root', level: 'deep-review' }));

  if (success) {
    await vi.waitFor(() => expect(target.querySelector('[title="Thinking level: deep-review"]')).not.toBeNull());
  } else {
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')?.textContent?.trim()).toBe(error));
    expect(target.querySelector('[title="Thinking level: focused"]')).not.toBeNull();
  }
});

it('keeps Pi thinking and model controls, and refreshes metadata after changing models', async () => {
  const conversation = conversationRegistry.viewed!;
  conversation.isStreaming = true;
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
  conversation.model = piModel;
  await tick();

  await chooseNextModel(target);
  await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_conversation_meta', conversationId: 'root' })));
  expect(send).toHaveBeenCalledWith({ type: 'set_model', conversationId: 'root', provider: 'anthropic', modelId: piNextModel.id });
  expect(modelButton(target, piNextModel.name)).toBeDefined();
});

it('changes the resident Agent model without offering a harness switch', async () => {
  const conversation = conversationRegistry.viewed!;
  conversation.durable = true;
  conversation.features = AGENT_CONVERSATION_FEATURES;
  conversation.model = currentModel;
  serverCapabilities.handleEvent({
    type: 'server_capabilities',
    voice: false,
    tagSnippets: [],
    harnesses: [{ id: 'external', label: 'External', models: [{ provider: 'other', id: 'other', name: 'External model' }] }],
  });
  const send = vi.spyOn(connection, 'send').mockImplementation(async (command) => {
    if (command.type === 'get_available_models') {
      return { id: 'list', success: true, data: { models: [currentModel, nextModel] } };
    }
    if (command.type === 'set_model') {
      return { id: 'change', success: true, data: { model: nextModel, thinkingLevel: 'high' } };
    }
    return { id: 'unexpected', success: false };
  });
  const target = await render();
  const next = await openModelOptions(target);
  expect(document.body.textContent).not.toContain('External model');
  next.click();
  await vi.waitFor(() => expect(modelButton(target, nextModel.name)).toBeDefined());
  expect(send).toHaveBeenCalledWith({ type: 'set_model', conversationId: 'root', provider: nextModel.provider, modelId: nextModel.id });
  expect(target.querySelector('[title="Thinking level: high"]')).not.toBeNull();
});

it('switches harness directly without a modal when picking another harness model on an empty draft', async () => {
  const conversation = conversationRegistry.viewed!;
  conversation.transcriptLoaded = true;
  conversation.harnessId = 'pi';
  conversation.harnessLabel = 'Pi';
  conversation.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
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
          conversationId: 'root',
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
      conversationId: 'root',
      harnessId: 'claude',
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
    }),
  );
  await vi.waitFor(() => expect(conversation.harnessId).toBe('claude'));
  expect(document.body.querySelector('[role="dialog"]')).toBeNull();
  expect(conversation.harnessLabel).toBe('Claude');
  expect(conversation.model?.id).toBe('claude-opus-4-6');
});

it('opens SwitchHarnessDialog with compaction prompt when switching harness on a non-empty conversation', async () => {
  const conversation = conversationRegistry.viewed!;
  conversation.harnessId = 'pi';
  conversation.harnessLabel = 'Pi';
  conversation.model = { provider: 'anthropic', id: 'claude-sonnet-4', name: 'Claude Sonnet 4' };
  conversation.messages = [{ role: 'user', content: [{ type: 'text', text: 'Existing work' }] }];
  conversation.messageKeys = ['m1'];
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
          conversationId: 'root',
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
      conversationId: 'root',
      harnessId: 'claude',
      provider: 'anthropic',
      modelId: 'claude-opus-4-6',
      compactionPrompt: 'Focus on open PR tasks',
    }),
  );
  await vi.waitFor(() => expect(document.body.querySelector('[role="dialog"]')).toBeNull());
});
