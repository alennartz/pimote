// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import StatusBar from './StatusBar.svelte';

const currentModel = { provider: 'Codex CLI', id: 'current', name: 'Current model' };
const nextModel = { provider: 'Codex CLI', id: 'next', name: 'Next model' };
let component: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  vi.stubGlobal('matchMedia', () => ({ matches: true }));
  sessionRegistry.addSession('root', '/workspace/root', 'root');
  sessionRegistry.switchTo('root');
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  sessionRegistry.removeSession('root');
  sessionRegistry.viewedSessionId = null;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

function externalSession(model: typeof currentModel | null = currentModel) {
  const session = sessionRegistry.viewed!;
  session.harnessId = 'codex';
  session.harnessLabel = 'Codex CLI';
  session.model = model;
  return session;
}

async function render(): Promise<HTMLElement> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(StatusBar, { target });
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

it('shows the external harness label without a picker when the session model is null', async () => {
  externalSession(null);
  const target = await render();
  expect(target.textContent).toContain('Codex CLI');
  expect(modelButton(target, 'No model')).toBeUndefined();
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

  expect(target.textContent).toContain('Codex CLI');
  expect(target.querySelector('[title^="Thinking level:"]')).toBeNull();
  await chooseNextModel(target);
  await vi.waitFor(() => expect(modelButton(target, nextModel.name)).toBeDefined());
  expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: 'get_available_models', sessionId: 'root' }));
  expect(send).toHaveBeenCalledWith({ type: 'set_model', sessionId: 'root', provider: 'Codex CLI', modelId: nextModel.id });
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

it('disables model selection while an external session streams', async () => {
  externalSession().isStreaming = true;
  const target = await render();
  expect(modelButton(target)?.disabled).toBe(true);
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
