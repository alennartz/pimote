import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fauxAssistantMessage, fauxProvider, getCurrentSystemMessage } from '@earendil-works/pi-ai';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { afterEach, expect, it, vi } from 'vitest';
import { parseConfig } from '../config.js';
import type { PushNotificationService } from '../push-notification.js';
import { PimoteConversationManager } from '../conversation-manager.js';
import { browserShell } from './shell.js';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it.each(['available', 'missing'] as const)('sends browser guidance in its own section only when agent-browser is available (%s)', async (status) => {
  const cwd = await mkdtemp(join(tmpdir(), 'pimote-browser-prompt-'));
  vi.stubEnv('PI_CODING_AGENT_DIR', cwd);
  vi.spyOn(await import('./runtime.js'), 'browserCapability').mockResolvedValue({ status });
  const faux = fauxProvider();
  const runtime = await ModelRuntime.create({ authPath: join(cwd, 'auth.json'), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  vi.spyOn(ModelRuntime, 'create').mockResolvedValue(runtime);
  const push = { notify: async () => {} } as unknown as PushNotificationService;
  const manager = await PimoteConversationManager.create(parseConfig(JSON.stringify({ roots: [cwd] })), push, { browserShell });
  try {
    const { session } = manager.getSlot(await manager.openConversation(cwd))!;
    await session.setModel(faux.getModel());
    const requests: Array<Record<string, string>> = [];
    faux.setResponses([
      (context) => {
        requests.push(getCurrentSystemMessage(context.messages)?.sections ?? {});
        return fauxAssistantMessage('Done');
      },
    ]);
    await session.prompt('Inspect the page');
    expect(requests).toHaveLength(1);
    const [sections] = requests;
    expect(sections.rules).not.toContain('agent-browser');
    if (status === 'available') {
      expect(sections['agent-browser']).toContain('AGENT_BROWSER_SESSION');
      expect(sections['agent-browser']).toContain('--session');
    } else {
      expect(sections['agent-browser']).toBeUndefined();
    }
  } finally {
    await manager.dispose();
    await rm(cwd, { recursive: true, force: true });
  }
});
