import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { MANAGER_INPUT, makeBrowserHelpers } from '../lib/browser.mjs';
import { REPO_ROOT } from '../lib/sandbox.mjs';
import { WsProbe } from '../lib/ws-probe.mjs';
import { startSandbox } from './sandbox.mjs';
import { scenes } from './scenes.mjs';

const help = `Usage: npm run shot -- [SCENE | ./scene.mjs] [options]

Scenes: ${Object.keys(scenes).join(', ')}. Default: conversation.

  --mobile           Use a 390x844 viewport instead of 1440x900
  --viewport WxH     Set the viewport explicitly
  --out FILE.png     Write to this path (default: .artifacts/ux-shots/SCENE-WxH.png)
  --stay             Keep the server and browser session open until Ctrl-C
  --list             List built-in scenes
  --help             Show this help

Uses the local build. Run npm run build once, then rebuild the workspace you edit.
See tools/manual-test/ux-shots/README.md for custom scenes and extension setup.`;

function viewport(spec) {
  const match = /^(\d+)x(\d+)$/i.exec(spec);
  if (!match || match.slice(1).some((n) => Number(n) < 1 || Number(n) > 8192)) {
    throw new Error('Expected --viewport WIDTHxHEIGHT, with each dimension between 1 and 8192.');
  }
  return match.slice(1).map(Number);
}

async function openMockConversation(url, workspaceDir) {
  const probe = new WsProbe(Number(new URL(url).port), randomUUID());
  await probe.open();
  async function request(command) {
    const result = await probe.send(command);
    if (!result.success) {
      throw new Error(`${command.type}: ${result.error}`);
    }
    return result.data;
  }
  try {
    const { conversationId } = await request({ type: 'open_conversation', workspacePath: workspaceDir });
    const { state } = await request({ type: 'get_state', conversationId });
    if (state.model?.provider !== 'mock' || state.model.id !== 'mock') {
      throw new Error(`Expected mock/mock, got ${JSON.stringify(state.model)}. No prompt sent.`);
    }
    return `${url}/conversations/${encodeURIComponent(conversationId)}`;
  } finally {
    probe.close();
  }
}

function sceneContext({ url, workspaceDir }, browser) {
  let chatUrl;
  async function openChat() {
    chatUrl ??= await openMockConversation(url, workspaceDir);
    await browser('open', chatUrl);
    await browser('wait', '#conversation-composer:not(:disabled)');
  }
  async function turn(prompt, directives) {
    if (!chatUrl) {
      await openChat();
    }
    await writeFile(join(workspaceDir, '.ux-prompts.json'), JSON.stringify({ prompt, script: `mock:\n${directives}` }));
    await browser('fill', '#conversation-composer', prompt);
    await browser('click', 'button[title="Send"]');
  }
  return { url, workspaceDir, browser, openChat, turn };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      mobile: { type: 'boolean' },
      viewport: { type: 'string' },
      out: { type: 'string' },
      stay: { type: 'boolean' },
      list: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    return console.log(help);
  }
  if (values.list) {
    return console.log(Object.keys(scenes).join('\n'));
  }
  if (positionals.length > 1 || (values.mobile && values.viewport)) {
    throw new Error(help);
  }
  const [width, height] = viewport(values.viewport ?? (values.mobile ? '390x844' : '1440x900'));
  const name = positionals[0] ?? 'conversation';
  const recipe = name.endsWith('.mjs') ? await import(pathToFileURL(resolve(name)).href) : null;
  const scene = recipe ? recipe.default : Object.hasOwn(scenes, name) && scenes[name];
  if (typeof scene !== 'function') {
    throw new Error(`Unknown scene or missing default function: ${name}. Try --list.`);
  }
  const output = resolve(values.out ?? join(REPO_ROOT, '.artifacts', 'ux-shots', `${basename(name, '.mjs')}-${width}x${height}.png`));
  if (!output.toLowerCase().endsWith('.png')) {
    throw new Error('--out must name a .png file.');
  }
  await mkdir(dirname(output), { recursive: true });

  const controller = new AbortController();
  const interrupt = () => controller.abort();
  process.once('SIGINT', interrupt);
  process.once('SIGTERM', interrupt);
  const { signal } = controller;
  const session = `ux-${randomUUID().slice(0, 8)}`;
  const { browser: invoke } = makeBrowserHelpers({ session });
  async function browser(...args) {
    signal.throwIfAborted();
    return (await invoke(args, { retries: 0 })).stdout.trimEnd();
  }
  let sandbox;
  let browserStarted = false;
  try {
    sandbox = await startSandbox({ signal, setup: recipe?.setup });
    console.log(`Pimote: ${sandbox.url}\nWorkspace: ${sandbox.workspaceDir}\nBrowser: agent-browser --session ${session}`);
    browserStarted = true;
    await browser('set', 'viewport', String(width), String(height));
    await browser('open', sandbox.url);
    await browser('wait', width < 768 ? '[aria-label="Search workspaces"]' : MANAGER_INPUT);
    async function capture(label) {
      if (label !== undefined && !/^[a-z0-9][a-z0-9-]*$/i.test(label)) {
        throw new Error('Capture labels must use letters, digits, and hyphens.');
      }
      const path = label === undefined ? output : `${output.slice(0, -4)}-${label}.png`;
      await browser('eval', 'document.fonts.ready.then(() => true)');
      await browser('screenshot', path);
      console.log(`Screenshot: ${path}`);
    }
    await scene({ ...sceneContext(sandbox, browser), capture });
    await capture();
    if (values.stay && !signal.aborted) {
      console.log(`Continue: agent-browser --session ${session} snapshot -i\nPress Ctrl-C to stop.`);
      await once(signal, 'abort');
    }
  } catch (error) {
    if (!signal.aborted) {
      if (browserStarted) {
        const snapshot = await invoke(['snapshot', '-i'], { allowFailure: true, timeoutMs: 3000, retries: 0 }).catch(() => null);
        if (snapshot?.stdout) {
          console.error(snapshot.stdout.slice(-2000));
        }
      }
      throw error;
    }
    process.exitCode = 130;
  } finally {
    try {
      if (browserStarted) {
        await invoke(['close'], { allowFailure: true, timeoutMs: 5000, retries: 0 });
      }
    } finally {
      await sandbox?.close();
      process.off('SIGINT', interrupt);
      process.off('SIGTERM', interrupt);
    }
  }
}

try {
  await main();
} catch (error) {
  console.error(`shot: ${error.message}`);
  process.exitCode = 1;
}
