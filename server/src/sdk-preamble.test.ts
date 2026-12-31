import { spawnSync } from 'node:child_process';
import { readFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { findPackageJSON } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { Model } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

const customPreamble = 'Custom identity for this conversation.';
const explicitPrompt = 'Explicit system identity.';
const voiceSection = 'Voice input is enabled.';
const model: Model<'preamble-regression'> = {
  id: 'local',
  name: 'Local test model',
  provider: 'preamble-regression',
  api: 'preamble-regression',
  baseUrl: 'offline://preamble-regression',
  reasoning: false,
  input: ['text'],
  contextWindow: 100_000,
  maxTokens: 1000,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

interface ObservedPrompts {
  before: string;
  after: string;
  provider: string;
  providerPreamble?: string | null;
}

interface Scenario {
  customPrompt?: string;
  preamble?: string;
  invalidSection?: boolean;
}

async function withExtension<T>(scenario: Scenario, run: (directory: string, extension: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'pimote-preamble-'));
  const extension = join(directory, 'preamble-extension.mjs');
  try {
    const piAi = fileURLToPath(import.meta.resolve('@earendil-works/pi-ai'));
    await writeFile(
      extension,
      `
import { createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentSystemPrompt } from ${JSON.stringify(piAi)};

export default function (pi) {
  let before;
  let after;
  pi.on('before_agent_start', (event) => {
    before = event.systemPrompt;
    event.systemPromptOptions.sections.preamble = ${JSON.stringify(scenario.preamble ?? customPreamble)};
    event.systemPromptOptions.sections.voice = ${JSON.stringify(voiceSection)};
    ${scenario.invalidSection ? "event.systemPromptOptions.sections['invalid name'] = 'Invalid section';" : ''}
  });
  pi.on('before_agent_start', (event) => { after = event.systemPrompt; });
  pi.registerProvider('preamble-regression', {
    baseUrl: 'offline://preamble-regression',
    apiKey: 'test-key',
    api: 'preamble-regression',
    models: [{
      id: 'local', name: 'Local test model', reasoning: false, input: ['text'],
      contextWindow: 100000, maxTokens: 1000,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }],
    streamSimple(model, context) {
      const provider = getCurrentSystemPrompt(context.messages);
      const providerPreamble = getCurrentSystemMessage(context.messages)?.sections?.preamble;
      const message = {
        role: 'assistant',
        content: [{ type: 'text', text: JSON.stringify({ before, after, provider, providerPreamble }) }],
        api: model.api, provider: model.provider, model: model.id,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        stopReason: 'stop', timestamp: 1,
      };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: 'done', reason: 'stop', message });
      stream.end(message);
      return stream;
    },
  });
}
`,
    );
    return await run(directory, extension);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

async function runSdk(scenario: Scenario = {}): Promise<ObservedPrompts> {
  return withExtension(scenario, async (directory, extension) => {
    const agentDir = join(directory, 'agent');
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
    const resourceLoader = new DefaultResourceLoader({
      cwd: directory,
      agentDir,
      settingsManager,
      additionalExtensionPaths: [extension],
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
      systemPrompt: scenario.customPrompt,
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: directory,
      agentDir,
      model,
      noTools: 'all',
      resourceLoader,
      sessionManager: SessionManager.inMemory(directory),
      settingsManager,
    });
    try {
      await session.bindExtensions({});
      await session.prompt('Hello');
      const text = session.getLastAssistantText();
      expect(text).toBeDefined();
      return JSON.parse(text!) as ObservedPrompts;
    } finally {
      session.dispose();
    }
  });
}

async function runCli(scenario: Scenario = {}): Promise<ObservedPrompts> {
  return withExtension(scenario, async (directory, extension) => {
    const packageJsonPath = findPackageJSON('@earendil-works/pi-coding-agent', import.meta.url);
    if (!packageJsonPath) {
      throw new Error('Cannot find the installed Pi package');
    }
    const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8')) as { bin: { pi: string } };
    const cli = join(dirname(packageJsonPath), packageJson.bin.pi);
    const args = [
      cli,
      '--agent-dir',
      join(directory, 'agent'),
      '--no-session',
      '--no-context-files',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
      '--no-mcp',
      '--no-tools',
      '--extension',
      extension,
      '--provider',
      'preamble-regression',
      '--model',
      'local',
      ...(scenario.customPrompt === undefined ? [] : ['--system-prompt', scenario.customPrompt]),
      '--print',
      'Hello',
    ];
    const result = spawnSync(process.execPath, args, {
      cwd: directory,
      env: { PATH: process.env.PATH, HOME: directory, USERPROFILE: directory, SYSTEMROOT: process.env.SYSTEMROOT, NO_COLOR: '1' },
      encoding: 'utf8',
      timeout: 15_000,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status !== 0) {
      throw new Error(result.stderr || `Pi exited with status ${result.status}`);
    }
    return JSON.parse(result.stdout.trim()) as ObservedPrompts;
  });
}

describe.each([
  ['SDK', runSdk],
  ['CLI', runCli],
] as const)('installed Pi %s preamble', (_name, run) => {
  it('lets an extension replace the default preamble without losing other sections', async () => {
    const { after, provider, providerPreamble } = await run();
    expect(providerPreamble).toBe(customPreamble);
    for (const prompt of [after, provider]) {
      expect(prompt.startsWith(customPreamble)).toBe(true);
      expect(prompt).toContain(voiceSection);
    }
  }, 20_000);

  it('accepts an empty preamble without restoring the default', async () => {
    const { after, provider, providerPreamble } = await run({ preamble: '' });
    expect(providerPreamble).toBe('');
    for (const prompt of [after, provider]) {
      expect(prompt).toContain(voiceSection);
    }
  }, 20_000);

  it('gives an explicit system prompt precedence over the extension preamble', async () => {
    const { before, after, provider } = await run({ customPrompt: explicitPrompt });
    expect(before.startsWith(explicitPrompt)).toBe(true);
    for (const prompt of [after, provider]) {
      expect(prompt.startsWith(explicitPrompt)).toBe(true);
      expect(prompt).not.toContain(customPreamble);
      expect(prompt).toContain(voiceSection);
    }
  }, 20_000);

  it('still rejects invalid section names', async () => {
    await expect(run({ invalidSection: true })).rejects.toThrow();
  }, 20_000);
});
