#!/usr/bin/env bash
set -euo pipefail

PIMOTE_TARBALL=$(basename "$1")
TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT
cp "$1" "$TMPDIR/"
cd "$TMPDIR"
npm init -y >/dev/null
npm install --ignore-scripts "./$PIMOTE_TARBALL"
npx pimote help
HOME="$TMPDIR" XDG_CONFIG_HOME="$TMPDIR/config" XDG_STATE_HOME="$TMPDIR/state" ./node_modules/.bin/pimote-migrate --check
node --input-type=module - "$TMPDIR" <<'NODE'
import { readFile, readdir } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';

const root = process.argv[2];
const packageRoot = join(root, 'node_modules', '@pimote', 'pimote');
const manifest = JSON.parse(await readFile(join(packageRoot, 'package.json'), 'utf8'));
if (manifest.scripts?.postinstall) {
  throw new Error('Pimote still declares a postinstall script');
}

const resolve = createRequire(join(packageRoot, 'package.json')).resolve;
for (const optional of ['onnxruntime-node', '@huggingface/tokenizers']) {
  try {
    resolve(optional);
    throw new Error(`Unexpected default installation of ${optional}`);
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
  }
}
const { openAgent } = await import(pathToFileURL(resolve('p-agents')));
const { createWebExtension } = await import(pathToFileURL(resolve('p-agents/web')));
const runtime = await openAgent({
  directory: join(root, 'agent'),
  extensions: [createWebExtension({ cacheDirectory: join(root, 'web-cache') })],
  settings: {
    model: { provider: 'openai', modelId: 'gpt-6-luna' },
    thinkingLevel: 'high',
    brain: {
      embeddingDimensions: 2,
      embedder: {
        async embed() { return [1, 0]; },
        async embedBatch(texts) { return texts.map(() => [1, 0]); },
      },
    },
  },
});
try {
  await runtime.createConversation();
} finally {
  await runtime.close();
}

const piPath = join(packageRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'agent-session.js');
const piSource = await readFile(piPath, 'utf8');
for (const marker of [
  'try {\n            this._activeAgentRun = undefined;\n            this._cacheWarmer?.onAgentSettled();',
  'finally {\n            this._resolveIdleWaitIfIdle();',
  'catch (error) {\n                try {\n                    await this._emitAgentSettled();',
]) {
  if (!piSource.includes(marker)) {
    throw new Error(`Bundled Pi is not patched: ${marker}`);
  }
}

const promptPath = join(packageRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'core', 'system-prompt.js');
const promptSource = await readFile(promptPath, 'utf8');
for (const marker of [
  'customSections.preamble ??',
  'if (!SYSTEM_PROMPT_SECTION_NAME.test(name)) {',
  'if (content && name !== "preamble")',
]) {
  if (!promptSource.includes(marker)) {
    throw new Error(`Bundled Pi preamble override is not patched: ${marker}`);
  }
}
if (promptSource.includes('|| name === "preamble"')) {
  throw new Error('Bundled Pi still rejects the preamble section');
}

const bundleDirectory = join(packageRoot, 'node_modules', '@earendil-works', 'pi-coding-agent', 'dist', 'bundle', 'chunks');
const promptBundles = [];
for (const entry of await readdir(bundleDirectory, { withFileTypes: true })) {
  if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
  const bundlePath = join(bundleDirectory, entry.name);
  const bundleSource = await readFile(bundlePath, 'utf8');
  const start = bundleSource.indexOf('function buildSystemPromptSections(');
  if (start === -1) continue;
  const end = bundleSource.indexOf('function buildSystemPromptState(', start);
  if (end === -1) continue;
  promptBundles.push({ path: bundlePath, source: bundleSource.slice(start, end) });
}

if (promptBundles.length !== 1) {
  throw new Error(`Could not find one bundled Pi prompt builder under ${bundleDirectory}`);
}

const [promptBundle] = promptBundles;
const bundleMarkers = [
  'if(!SYSTEM_PROMPT_SECTION_NAME.test(name))throw new Error',
  'promptSections.preamble=customSections.preamble??',
  'content&&name!=="preamble"&&(promptSections[name]=content);',
];
if (bundleMarkers.some((marker) => !promptBundle.source.includes(marker)) || promptBundle.source.includes('name==="preamble"')) {
  throw new Error(`Bundled Pi CLI preamble override is not patched: ${promptBundle.path}`);
}
NODE
