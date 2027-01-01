import { createHash } from 'node:crypto';
import { readFile, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import type { Extension } from '@earendil-works/pi-durable';
import { createCodingTools } from '@earendil-works/pi-durable/tools';
import { createJiti } from 'jiti';
import type { AgentConfig } from './config.js';
import { loadMcp } from './mcp.js';
import { loadAgentSkills } from './skills.js';

export function trustDigest(local: AgentConfig): string | undefined {
  const { extensions = [], skills = [], mcpServers = {} } = local;
  if (!extensions.length && !skills.length && !Object.keys(mcpServers).length) {
    return;
  }
  return createHash('sha256').update(JSON.stringify({ extensions, skills, mcpServers })).digest('hex');
}

function checkTrust(cwd: string, global: AgentConfig, local: AgentConfig) {
  const digest = trustDigest(local);
  if (digest && global.trustedExtras?.[cwd] !== digest) {
    throw new Error(
      `Untrusted Agent extras. Review the referenced code, skills and MCP servers in Agent settings. Approve there or add ${JSON.stringify({ [cwd]: digest })} to agents.trustedExtras in the server config.`,
    );
  }
}

function expand(path: string) {
  return path.startsWith('~/') ? resolve(homedir(), path.slice(2)) : path;
}

function paths(global: Array<string> = [], local: Array<string> = [], cwd: string) {
  return [
    ...global.map((path) => {
      const absolute = expand(path);
      if (!isAbsolute(absolute)) {
        throw new Error(`Global Agent path must be absolute: ${path}`);
      }
      return absolute;
    }),
    ...local.map((path) => resolve(cwd, expand(path))),
  ];
}

function modulePath(specifier: string) {
  return fileURLToPath(import.meta.resolve(specifier));
}

type Factory = (host: { cwd: string; onClose(dispose: () => void | Promise<void>): void }) => Extension | Promise<Extension>;

function isFactory(value: unknown): value is Factory {
  return typeof value === 'function';
}

function isExtension(value: unknown): value is Extension {
  return !!value && typeof value === 'object' && 'name' in value && typeof value.name === 'string' && value.name.trim().length > 0;
}

async function loadModules(cwd: string, files: Array<string>, resources: AsyncDisposableStack) {
  if (!files.length) {
    return [];
  }
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    fsCache: false,
    tryNative: false,
    alias: {
      '@earendil-works/pi-durable/tools': modulePath('@earendil-works/pi-durable/tools'),
      '@earendil-works/pi-durable': modulePath('@earendil-works/pi-durable'),
      '@earendil-works/pi-schema': modulePath('@earendil-works/pi-schema'),
    },
  });
  const extensions: Array<Extension> = [];
  for (const filename of files) {
    try {
      const mod = await jiti.evalModule(await readFile(filename, 'utf8'), { filename, async: true, forceTranspile: true });
      if (!mod || typeof mod !== 'object' || !('default' in mod)) {
        throw new Error('Missing default export');
      }
      const value = isFactory(mod.default) ? await mod.default({ cwd, onClose: (dispose) => resources.defer(dispose) }) : mod.default;
      if (!isExtension(value)) {
        throw new Error('Expected a default pi-durable Extension or factory');
      }
      extensions.push(value);
    } catch (error) {
      throw new Error(`Cannot load Agent extension ${filename}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  return extensions;
}

export async function loadAgentExtensions(folder: string, global: AgentConfig, local: AgentConfig) {
  const cwd = await realpath(folder);
  checkTrust(cwd, global, local);
  await using resources = new AsyncDisposableStack();
  const extensions: Array<Extension> = [createCodingTools()];
  const skills = loadAgentSkills(cwd, paths(global.skills, local.skills, cwd));
  if (skills) {
    extensions.push(skills);
  }
  extensions.push(...(await loadModules(cwd, paths(global.extensions, local.extensions, cwd), resources)));
  for (const [settings, base] of [
    [global, homedir()],
    [local, cwd],
  ] as const) {
    for (const [name, config] of Object.entries(settings.mcpServers ?? {})) {
      if (settings === local && Object.hasOwn(global.mcpServers ?? {}, name)) {
        throw new Error(`Duplicate MCP server: ${name}`);
      }
      const extension = await loadMcp(name, config, base, resources);
      if (extension) {
        extensions.push(extension);
      }
    }
  }
  const names = new Set<string>();
  for (const extension of extensions) {
    if (names.has(extension.name)) {
      throw new Error(`Duplicate Agent extension: ${extension.name}`);
    }
    names.add(extension.name);
  }
  const live = resources.move();
  return { extensions, close: () => live.disposeAsync() };
}
