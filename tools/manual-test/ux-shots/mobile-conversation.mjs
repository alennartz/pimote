import { access, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const report = 'release-checklist.md';
const summary = 'The release checklist is ready. The examples run as written, and the upgrade guide needs one rollback step.';
const children = [
  {
    id: 'scout',
    task: 'Check the upgrade guide for gaps.',
    reply: 'The upgrade guide covers setup and verification. Add one rollback step before the release.',
    usage: { input: 3440, output: 240, cacheRead: 1280, cost: { input: 0.011, output: 0.004, cacheRead: 0.001 } },
  },
  {
    id: 'reviewer',
    task: 'Check that the release examples run as written.',
    reply: 'Both examples run as written. The commands match the current options.',
    usage: { input: 2750, output: 182, cacheRead: 640, cost: { input: 0.008, output: 0.003, cacheRead: 0.001 } },
  },
];

export function childPrompts(pi) {
  pi.on('before_provider_request', ({ payload }, ctx) => {
    if (ctx.model?.provider !== 'mock' || ctx.model.id !== 'mock') {
      return;
    }
    const { messages } = payload;
    const index = messages.findLastIndex((message) => message.role === 'user');
    const content = messages[index]?.content;
    const task = typeof content === 'string' ? content : content?.map((part) => (part.type === 'text' ? part.text : '')).join('');
    const child = children.find((entry) => entry.task === task);
    if (!child) {
      return;
    }
    const text = `mock:\ntext ${JSON.stringify(child.reply)}\nusage ${JSON.stringify(child.usage)}`;
    return { ...payload, messages: messages.with(index, { ...messages[index], content: [{ type: 'text', text }] }) };
  });
}

export async function setup({ agentDir, workspaceDir, configPath }) {
  const userPath = join(agentDir, 'settings.json');
  const projectSettingsPath = join(workspaceDir, '.pi', 'settings.json');
  const [user, project, config] = await Promise.all([userPath, projectSettingsPath, configPath].map(async (path) => JSON.parse(await readFile(path, 'utf8'))));
  const mockPath = 'extensions/mock-provider/index.ts';
  const myPi = [...user.packages, ...project.packages].find((pkg) => pkg.extensions?.includes(`+${mockPath}`))?.source;
  if (!myPi) {
    throw new Error('The UX sandbox did not resolve the my-pi mock provider.');
  }
  const subagents = join(myPi, 'extensions', 'subagents', 'index.ts');
  await access(subagents);
  const childExtension = join(agentDir, 'ux-child-prompts.mjs');
  await writeFile(childExtension, `export { childPrompts as default } from ${JSON.stringify(import.meta.filename)};\n`);
  await Promise.all([
    writeFile(
      userPath,
      JSON.stringify({
        defaultProvider: 'mock',
        defaultModel: 'mock',
        enabledModels: ['mock/mock'],
        defaultProjectTrust: 'never',
        extensions: [join(myPi, mockPath), subagents, fileURLToPath(new URL('scene-prompts.mjs', import.meta.url)), childExtension],
      }),
    ),
    writeFile(projectSettingsPath, '{}'),
    writeFile(configPath, JSON.stringify({ ...config, defaultTheme: 'pimote/tokyo-night' })),
    rm(join(dirname(configPath), 'extensions'), { recursive: true, force: true }),
    writeFile(join(workspaceDir, report), '# Release checklist\n\n- [x] Run the examples.\n- [ ] Add a rollback step to the upgrade guide.\n'),
  ]);
}

export default async function ({ turn, browser, capture }) {
  const click = (name) => browser('find', 'role', 'button', 'click', '--name', name, '--exact');
  const waitForText = (text) => browser('wait', '--text', text);
  const agents = children.map(({ id, task }) => ({ id, task, model: 'mock/mock' }));
  await turn(
    'What is left on the release checklist?',
    [
      `tool subagent ${JSON.stringify({ agents })}`,
      'next',
      'tool wait {"agents":"all"}',
      'next',
      `tool pimote_send_file ${JSON.stringify({ path: report })}`,
      'next',
      `text ${JSON.stringify(summary)}`,
      'usage {"input":6750,"output":430,"cacheRead":2460,"cost":{"input":0.025,"output":0.011,"cacheRead":0.002}}',
    ].join('\n'),
  );
  await waitForText(summary);
  await browser('wait', 'button[title="Send"]');
  await click('Dismiss download notification');
  await capture('chat');
  await click('Conversation actions');
  await waitForText(report);
  if ((await browser('snapshot', '-i')).includes('textbox "Message"')) {
    throw new Error('The background composer is still exposed while Conversation actions is open.');
  }
  await capture('actions');
  await click('Back to chat');
  await browser('wait', '--fn', '!document.querySelector(\'[role="dialog"]\')');
  await click('Subagent board');
  await browser('wait', 'button[aria-label="Switch board"]');
  await capture('board');
  await click('Subagents');
  await click('Inspect scout');
  await browser('wait', 'section[aria-label="Selected subagent details"]');
  await capture('scout-inspector');
  await click('Open scout chat');
  await browser('wait', 'button[aria-label="Close child view"]');
  await waitForText(children[0].reply);
  await click('Subagent board');
  await browser('wait', 'button[aria-label="Switch board"]');
  await click('Subagents');
  await browser('wait', 'button[aria-label="Return to scout chat"][aria-current="page"]');
  await browser('press', 'Escape');
  await browser('wait', 'button[aria-label="Switch board"]');
  await browser('press', 'Escape');
  await browser('wait', 'button[aria-label="Subagent board"]:focus');
}
