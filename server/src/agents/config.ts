import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';

const nonblank = T.String({ pattern: String.raw`\S` });
const model = T.Optional(T.String({ pattern: String.raw`^[^/\s]+/\S+$` }));
const positive = T.Integer({ minimum: 1 });
const workspaceGlobs = T.Array(T.String({ maxLength: 4096, pattern: String.raw`^(?=.*\S)[^\x00\r\n]+$` }));
const embedding = T.Object(
  {
    model: nonblank,
    dimensions: positive,
    baseUrl: T.Optional(nonblank),
    endpointFile: T.Optional(nonblank),
    apiKeyFile: T.Optional(nonblank),
    cacheDir: T.Optional(nonblank),
    threads: T.Optional(positive),
  },
  { additionalProperties: false },
);
const settings = {
  model,
  memoryModel: model,
  dreamModel: model,
  decision: model,
  extensions: T.Optional(T.Array(nonblank)),
  skills: T.Optional(T.Array(nonblank)),
  mcpServers: T.Optional(T.Record(T.String(), T.Unknown())),
};
const globalSchema = T.Object(
  {
    ...settings,
    embedding: T.Optional(embedding),
    trustedExtras: T.Optional(T.Record(T.String(), nonblank)),
  },
  { additionalProperties: false },
);
const localSchema = T.Object(
  {
    ...settings,
    name: T.Optional(nonblank),
    description: T.Optional(T.String()),
    iconSvg: T.Optional(T.String()),
    workspaces: T.Optional(workspaceGlobs),
  },
  { additionalProperties: false },
);

export type AgentConfig = Static<typeof globalSchema>;
export type AgentEmbedding = Static<typeof embedding>;

export function parseAgentConfig(value: unknown, configPath: string, home: string): AgentConfig | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (!Value.Check(globalSchema, value)) {
    const problem = Value.Errors(globalSchema, value)[0];
    throw new Error(`Invalid config agents${problem?.instancePath ?? ''} in ${configPath}: ${problem?.message ?? 'check Agent settings'}`);
  }
  if (value.embedding) {
    for (const field of ['endpointFile', 'apiKeyFile', 'cacheDir'] as const) {
      const path = value.embedding[field];
      if (path) {
        value.embedding[field] = path.startsWith('~/') ? join(home, path.slice(2)) : resolve(dirname(configPath), path);
      }
    }
  }
  return value;
}

export async function readAgentConfig(folder: string): Promise<Static<typeof localSchema>> {
  const path = join(folder, '.pimote', 'agent.json');
  let content: string;
  try {
    if (!(await lstat(dirname(path))).isDirectory() || !(await lstat(path)).isFile()) {
      throw new Error('Expected regular Agent settings, not links or special files.');
    }
    content = await readFile(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return {};
    }
    throw new Error(`Cannot read ${path}`, { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(content);
  } catch {
    throw new Error(`Invalid JSON in ${path}`);
  }
  if (!Value.Check(localSchema, value)) {
    const problem = Value.Errors(localSchema, value)[0];
    throw new Error(
      `Invalid Agent settings in ${path}${problem?.instancePath ?? ''}: ${problem?.message ?? 'check settings'}. Configure embedding and trustedExtras in Pimote, not the Agent.`,
    );
  }
  return value;
}

export function workspacePatterns(input: unknown): Array<string> {
  if (!Value.Check(workspaceGlobs, input)) {
    throw new Error('Expected an array of non-empty workspace path patterns.');
  }
  return [...new Set(input.map((pattern) => pattern.trim()))];
}

export async function updateAgentConfig(folder: string, patch: Pick<Static<typeof localSchema>, 'workspaces' | 'iconSvg'>): Promise<void> {
  const settings = join(folder, '.pimote');
  if (!(await lstat(folder)).isDirectory()) {
    throw new Error('Expected an Agent directory.');
  }
  const config = { ...(await readAgentConfig(folder)), ...patch };
  await mkdir(settings, { recursive: true });
  const temporary = join(settings, `.agent-${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(settings, 'agent.json'));
  } finally {
    await rm(temporary, { force: true });
  }
}
