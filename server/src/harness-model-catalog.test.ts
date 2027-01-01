import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ExternalHarness } from '@pimote/sdk/pimote';
import { expect, it, vi } from 'vitest';
import { HARNESS_DEFAULT_MODEL_ID } from '../../shared/dist/index.js';
import { ExternalConversations } from './external-conversations.js';
import { HarnessModelCatalog } from './harness-model-catalog.js';

it('starts with a harness default, then offers the models and efforts learned during the first open', async ({ onTestFinished }) => {
  const stateDirectory = await mkdtemp(join(tmpdir(), 'pimote-harness-catalog-'));
  onTestFinished(() => rm(stateDirectory, { recursive: true, force: true }));
  const model = { id: 'fast', name: 'Fast' };
  const effort = { id: 'quick', name: 'Quick' };
  const open = vi.fn<ExternalHarness['open']>(async () => ({
    externalId: 'first',
    models: { snapshot: () => ({ current: model, available: [model, { id: 'deep', name: 'Deep' }] }), select: async () => {} },
    thinking: { snapshot: () => ({ current: effort, available: [effort] }), select: async () => {} },
    prompt: async () => 'completed',
    cancel: async () => {},
    dispose: async () => {},
  }));
  const harnesses = [{ id: 'fixture', label: 'Fixture', supportsDefaultModel: true, open }];
  const catalog = new HarnessModelCatalog({ stateDirectory });
  await catalog.load();
  await catalog.probeHarnesses(harnesses);
  const target = catalog.defaultModel(harnesses);
  expect(target).toEqual({ harnessId: 'fixture', provider: 'fixture', modelId: HARNESS_DEFAULT_MODEL_ID });
  expect(open).not.toHaveBeenCalled();

  const changed = vi.fn();
  const conversations = await ExternalConversations.load({
    directory: join(stateDirectory, 'external-conversations'),
    harnesses: () => harnesses,
    modelCatalog: catalog,
    onModelsCatalogChanged: changed,
    registerMcp: async () => ({ server: { name: 'pimote', url: 'http://localhost/mcp', headers: [] } }),
  });
  onTestFinished(() => conversations.shutdown());
  const slot = await conversations.create(stateDirectory, target.harnessId, target);
  expect(open.mock.calls[0][0].modelId).toBeUndefined();
  expect(open.mock.calls[0][0].thinkingLevel).toBeUndefined();
  expect(slot.sync().state.model).toMatchObject(model);
  await vi.waitFor(() => expect(changed).toHaveBeenCalled());

  const reloaded = new HarnessModelCatalog({ stateDirectory });
  await reloaded.load();
  const fresh = { id: 'fresh', label: 'Fresh', supportsDefaultModel: true, open };
  expect(reloaded.defaultModel([fresh, ...harnesses])).toEqual({ harnessId: 'fixture', provider: 'fixture', modelId: 'fast', thinkingLevel: 'quick' });
  const untried = { harnessId: 'fixture', modelId: 'deep' };
  expect(reloaded.defaultModel(harnesses, untried)).toEqual(untried);
  expect(reloaded.defaultModel(harnesses, target)).toEqual(target);
});
