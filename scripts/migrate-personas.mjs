#!/usr/bin/env -S node --import tsx
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { parseArgs } from 'node:util';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';
import { createNodeEngines } from '@surrealdb/node';
import { openEmbeddedBrain, resolveEmbeddingSelection, LOCAL_DEFAULT_EMBEDDING_MODEL, LLAMA_GRANITE_MODEL, LLAMA_GRANITE_DIMENSIONS } from 'p-agents/embedded';
import { Surreal } from 'surrealdb';
import { parse } from 'yaml';
import { AgentResources } from '../server/src/agents/models.ts';
import { parseConfig } from '../server/src/config.ts';
import { PIMOTE_CONFIG_PATH as configPath } from '../server/src/paths.ts';
import { seedAgentFiles } from '../server/src/workspace-seeding.ts';

const { values, positionals } = parseArgs({ options: { apply: { type: 'boolean' }, help: { type: 'boolean' } }, allowPositionals: true });
if (values.help) {
  console.log(`node --import tsx scripts/migrate-personas.mjs [--apply] [HOME ...]
Defaults to Manager. Explicit homes replace the default. Rehearses on private copies unless --apply is given.
Migrates local Granite personas to shared llama.cpp Granite. Stop pimote.service and other writers before applying.
If unset, takes Agent chat from Pimote's defaultModel and uses the endpoint and api-key files in ~/.config/llama-embeddings.
Retains prepared SOUL.md and .pimote/agent.json pairs, or seeds both from legacy AGENTS.md.
Preserves AGENTS.md, .pi, old config keys and Pi transcripts.`);
  process.exit(0);
}

const embedding = {
  model: 'llama',
  dimensions: LLAMA_GRANITE_DIMENSIONS,
  endpointFile: '~/.config/llama-embeddings/endpoint',
  apiKeyFile: '~/.config/llama-embeddings/api-key',
};

function requireGranite(settings, expected) {
  const selected = resolveEmbeddingSelection({ ...settings, hasExternalConfig: !!(settings?.baseUrl || settings?.apiKey) });
  assert.equal(selected.model, expected, 'Expected compatible Granite embeddings');
  assert.equal(selected.dimensions, embedding.dimensions);
}

function defaultChatModel({ provider, modelId, thinkingLevel } = {}) {
  assert(provider && modelId, 'Set agents.model in Pimote config.json before migrating');
  return `${provider}/${modelId}${thinkingLevel ? `:${thinkingLevel}` : ''}`;
}

function requireStopped() {
  const state = execFileSync('systemctl', ['--user', 'show', 'pimote.service', '-p', 'ActiveState', '--value'], { encoding: 'utf8' }).trim();
  assert.equal(state, 'inactive', 'Stop pimote.service before applying');
}

async function existing(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

async function preparedHome(home) {
  const soul = await existing(join(home, 'SOUL.md'));
  const folder = join(home, '.pimote');
  const settings = await existing(folder);
  if (!soul && !settings) {
    return false;
  }
  assert(soul?.isFile() && settings?.isDirectory() && (await existing(join(folder, 'agent.json')))?.isFile(), `Expected regular SOUL.md and .pimote/agent.json in ${home}`);
  assert(!(await existing(join(folder, 'agent'))), `Refusing to overwrite Agent state in ${home}`);
  return true;
}

async function inspect(home) {
  const prepared = await preparedHome(home);
  const { secondBrain } = JSON.parse(await readFile(join(home, '.pi/settings.json'), 'utf8'));
  const source = join(home, '.pi/private/brain.surreal');
  assert.equal(secondBrain?.dbPath, source, `Unexpected Second Brain path for ${home}`);
  requireGranite(secondBrain.embedding, LOCAL_DEFAULT_EMBEDDING_MODEL);
  assert.equal(await realpath(source), source);
  assert((await readdir(join(source, 'manifest'))).some((file) => file.endsWith('.manifest')), `Missing SurrealKV manifest: ${source}`);
  for (const entry of await readdir(source, { recursive: true, withFileTypes: true })) {
    assert(entry.isDirectory() || entry.isFile(), `Unexpected file in ${source}: ${entry.name}`);
  }
  return { home, source, prepared };
}

// Even opening SurrealKV and reading through Second Brain can change indexes and access counters. Only open copies.
const tables = ['article', 'entity', 'article_chunk', 'references', 'relates_to', 'derived_from', 'intake_chunk'];
async function snapshot(path) {
  const db = new Surreal({ engines: createNodeEngines() });
  try {
    await db.connect(`surrealkv://${path}`);
    await db.use({ namespace: 'brain', database: 'brain' });
    const [info] = await db.query('INFO FOR DB;');
    assert(tables.every((table) => Object.hasOwn(info.tables, table)), 'Missing legacy Second Brain tables');
    const rows = await db.query(tables.map((table) => `SELECT * OMIT access_count, last_accessed_at FROM ${table} ORDER BY id;`).join('\n'));
    for (const row of rows.flat()) {
      if (row.embedding) {
        assert.equal(row.embedding.length, embedding.dimensions, 'Unexpected vector dimensions');
      }
    }
    return rows;
  } finally {
    await db.close();
  }
}

async function rehearse(persona, stage, resources) {
  const { home, source, prepared } = persona;
  await mkdir(stage);
  if (prepared) {
    assert((await readFile(join(home, 'SOUL.md'), 'utf8')).trim(), `Empty SOUL.md in ${home}`);
    await mkdir(join(stage, '.pimote'));
    await cp(join(home, '.pimote/agent.json'), join(stage, '.pimote/agent.json'));
  } else {
    const instructions = await readFile(join(home, 'AGENTS.md'), 'utf8');
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(instructions);
    assert(match && match[2].trim(), `Expected persona instructions in ${home}`);
    const { kind, name, description = '' } = parse(match[1]);
    assert(kind === 'persona' && typeof name === 'string' && name.trim() && typeof description === 'string', `Invalid persona: ${home}`);
    await seedAgentFiles(stage, name, description, match[2].trim() + '\n');
  }
  const state = join(stage, '.pimote/agent');
  await mkdir(state);
  await writeFile(join(state, '.gitignore'), '*\n');
  // Let Pimote write the canonical embedding identity before introducing the existing brain.
  await resources.prepare(stage);
  const dbPath = join(state, 'brain');
  const pristine = join(stage, 'original');
  await cp(source, pristine, { recursive: true });
  execFileSync('diff', ['-qr', source, pristine], { stdio: 'ignore' });
  await cp(pristine, dbPath, { recursive: true });
  const before = await snapshot(dbPath);
  const { settings } = await resources.prepare(stage);
  const brain = await openEmbeddedBrain({ ...settings.brain, dbPath });
  try {
    const sample = before[1][0] ?? before[0][0];
    if (sample) {
      const id = String(sample.id);
      assert.equal((await brain.read(id))?.id, id, `Cannot read a memory in ${home}`);
      const results = await brain.search({ query: (sample.name || sample.content).slice(0, 110), limit: 6 });
      assert([...results.entities, ...results.articles].some((row) => row.id === id), `Memory search failed in ${home}`);
    }
  } finally {
    await brain.close();
  }
  const after = await snapshot(dbPath);
  for (const [index, rows] of before.entries()) {
    assert(JSON.stringify(rows) === JSON.stringify(after[index]), `Data changed in ${home}: ${tables[index]}`);
  }
  await rm(dbPath, { recursive: true });
  await rename(pristine, dbPath);
  const edges = before.slice(3, 6).reduce((n, rows) => n + rows.length, 0);
  console.log(`${home}: articles=${before[0].length} entities=${before[1].length} edges=${edges}; ${before[0].length || before[1].length ? 'recall OK' : 'empty graph'}`);
  return { home, stage, prepared };
}

async function publish(plans, original, updated) {
  requireStopped();
  assert((await readFile(configPath, 'utf8')) === original, 'Pimote config changed during migration');
  const undo = [];
  try {
    for (const { home, stage, prepared } of plans) {
      assert.equal(await preparedHome(home), prepared, `Agent files changed in ${home}`);
      const relative = prepared ? '.pimote/agent' : '.pimote';
      const dest = join(home, relative);
      await mkdir(dest);
      undo.push(() => rm(dest, { recursive: true }));
      for (const name of await readdir(join(stage, relative))) {
        await cp(join(stage, relative, name), join(dest, name), { recursive: true, force: false, errorOnExist: true });
      }
      if (!prepared) {
        await writeFile(join(home, 'SOUL.md'), await readFile(join(stage, 'SOUL.md')), { flag: 'wx' });
        undo.push(() => rm(join(home, 'SOUL.md')));
      }
    }
    if (updated !== original) {
      const backup = await mkdtemp(join(dirname(configPath), 'before-agents-'));
      await writeFile(join(backup, 'config.json'), original);
      console.log(`Config backup: ${backup}/config.json`);
      const next = join(backup, 'next.json');
      await writeFile(next, updated);
      await rename(next, configPath);
    }
  } catch (error) {
    for (const revert of undo.reverse()) {
      await revert();
    }
    throw error;
  }
}

async function main() {
  process.umask(0o077);
  if (values.apply) {
    requireStopped();
  }
  assert((await lstat(configPath)).isFile(), `Expected regular config: ${configPath}`);
  const original = await readFile(configPath, 'utf8');
  const raw = JSON.parse(original);
  const configured = parseConfig(original);
  raw.agents ??= {};
  raw.agents.model ??= defaultChatModel(raw.defaultModel);
  raw.agents.embedding ??= embedding;
  const updated = configured.agents?.embedding && configured.agents.model ? original : JSON.stringify(raw, null, 2) + '\n';
  const config = parseConfig(updated);
  requireGranite(config.agents.embedding, LLAMA_GRANITE_MODEL);
  const homes = await Promise.all((positionals.length ? positionals : [config.managerRoot]).map((path) => realpath(path)));
  assert.equal(new Set(homes).size, homes.length, 'Duplicate Agent home');
  const personas = await Promise.all(homes.map(inspect));
  console.log(`${values.apply ? 'Apply' : 'Dry run'}: chat=${config.agents.model}, shared llama.cpp Granite (${embedding.dimensions}); ${updated === original ? 'keep' : 'update'} ${configPath}`);
  await using cleanup = new AsyncDisposableStack();
  const temp = await mkdtemp(join(tmpdir(), 'pimote-migrate-'));
  cleanup.defer(() => rm(temp, { recursive: true, force: true }));
  const models = await ModelRuntime.create({ allowModelNetwork: false, refreshOnCreate: false });
  cleanup.defer(() => models.dispose());
  const resources = new AgentResources({ config: () => config, models });
  cleanup.defer(() => resources.close());
  const plans = [];
  for (const persona of personas) {
    if (values.apply) {
      const lock = await open(join(persona.source, 'LOCK'), 'r');
      cleanup.defer(() => lock.close());
      try {
        execFileSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'inherit', lock.fd] });
      } catch (error) {
        throw new Error(`Cannot exclusively lock ${persona.source}. Stop other writers before applying.`, { cause: error });
      }
    }
    plans.push(await rehearse(persona, join(temp, String(plans.length)), resources));
  }
  if (values.apply) {
    await publish(plans, original, updated);
  }
  console.log(values.apply ? 'Migrated. Legacy files retained.' : 'Checks passed. No migration applied.');
}

try {
  await main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
