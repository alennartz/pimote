import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join } from 'node:path';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { resolveUserName } from '../../../shared/dist/index.js';

export const serverIdPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$';
const uuid = T.String({ pattern: serverIdPattern });
const sharing = T.Union([T.Literal('none'), T.Literal('local'), T.Literal('everything')]);
const alias = T.String({ minLength: 1, maxLength: 100 });
const peerSchema = T.Object(
  {
    id: uuid,
    name: T.Optional(alias),
    token: T.String(),
    url: T.Optional(T.String()),
    headers: T.Optional(T.Record(T.String(), T.String())),
    import: T.Optional(T.Boolean()),
    share: T.Optional(sharing),
    shareManager: T.Optional(T.Boolean()),
    allowMessages: T.Optional(T.Boolean()),
    allowReshare: T.Optional(T.Boolean()),
  },
  { additionalProperties: false },
);
const configSchema = T.Object(
  {
    peers: T.Optional(T.Array(peerSchema)),
    aliases: T.Optional(T.Record(T.String(), alias)),
    users: T.Optional(T.Record(T.String(), T.Record(T.String(), T.String()))),
    retryMs: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  },
  { additionalProperties: false },
);

export type FederationConfig = Static<typeof configSchema>;
export type Peer = {
  id: string;
  url?: string;
  headers: Readonly<Record<string, string>>;
  token: string;
  share: Static<typeof sharing>;
  shareManager: boolean;
  allowMessages: boolean;
  allowReshare: boolean;
  import: boolean;
};
type Users = ReadonlyMap<string, ReadonlyMap<string, string>>;

export function readFederation(path: string): FederationConfig | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') {
      return;
    }
    throw error;
  }
  let config: unknown;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid federation JSON in ${path}`);
  }
  return checkConfig(config);
}

function checkConfig(config: unknown): FederationConfig {
  if (!Value.Check(configSchema, config)) {
    if (config && typeof config === 'object' && 'upstreams' in config) {
      throw new Error('Federation upstreams must be migrated to authenticated peers. See docs/shipped/federation.md');
    }
    throw new Error(
      'Invalid federation config: expected peers [{id, token, name?, url?, headers?, import?, share?, shareManager?, allowMessages?, allowReshare?}], optional aliases, users and retryMs',
    );
  }
  return config;
}

function resolveValue(value: string): string {
  if (!value.startsWith('$')) {
    return value;
  }
  const name = value.slice(1);
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
    throw new Error('Invalid federation environment reference: expected $NAME');
  }
  const resolved = process.env[name];
  if (!resolved) {
    throw new Error(`Missing or empty federation environment variable: ${name}`);
  }
  return resolved;
}

const reserved = new Set([
  'host',
  'origin',
  'connection',
  'upgrade',
  'content-length',
  'content-type',
  'transfer-encoding',
  'accept-encoding',
  'if-none-match',
  'expect',
  'keep-alive',
  'te',
  'trailer',
  'proxy-connection',
  '__proto__',
]);

function peerHeaders(extra: Record<string, string> = {}) {
  const headers = new Map<string, string>();
  for (const [key, value] of Object.entries(extra)) {
    const name = key.toLowerCase();
    validateHeaderName(key);
    if (reserved.has(name) || name.startsWith('sec-websocket-') || name.startsWith('x-pimote-') || headers.has(name)) {
      throw new Error(`Reserved or duplicate federation header: ${key}`);
    }
    const resolved = resolveValue(value);
    validateHeaderValue(key, resolved);
    headers.set(name, resolved);
  }
  return Object.fromEntries(headers);
}

function parsePeer(raw: Static<typeof peerSchema>): Peer {
  const { id, headers, share = 'none', allowReshare = false } = raw;
  const token = resolveValue(raw.token);
  if (token.trim().length < 32) {
    throw new Error('Federation peer token must contain at least 32 characters');
  }
  const { shareManager = false, allowMessages = true } = raw;
  if (shareManager && share === 'none') {
    throw new Error('Federation shareManager requires sharing');
  }
  if (allowReshare && share === 'none' && !allowMessages) {
    throw new Error('Federation allowReshare requires sharing or messaging');
  }
  if (headers && !raw.url) {
    throw new Error('Federation proxy headers require a dial URL');
  }
  const url = raw.url === undefined ? undefined : URL.parse(raw.url);
  if (raw.url !== undefined && (!url || !['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/`)) {
    throw new Error('Federation peer url must be an HTTP(S) origin');
  }
  return {
    id,
    token,
    share,
    shareManager,
    allowMessages,
    allowReshare,
    import: raw.import ?? false,
    url: url?.origin,
    headers: peerHeaders(headers),
  };
}

export function parseFederation(raw: FederationConfig) {
  const config = checkConfig(raw);
  const peers = (config.peers ?? []).map(parsePeer);
  if (new Set(peers.map((p) => p.id)).size !== peers.length) {
    throw new Error('Duplicate federation peer ID');
  }
  if (new Set(peers.map((p) => p.token)).size !== peers.length) {
    throw new Error('Use a different token for each federation peer');
  }
  const aliases = new Map<string, string>();
  for (const { id, name } of config.peers ?? []) {
    if (name?.trim()) {
      aliases.set(id, name.trim());
    }
  }
  for (const [id, name] of Object.entries(config.aliases ?? {})) {
    if (!Value.Check(uuid, id) || !name.trim()) {
      throw new Error('Federation aliases require a server UUID and a non-blank name');
    }
    aliases.set(id, name.trim());
  }
  const users = new Map<string, ReadonlyMap<string, string>>();
  for (const [sender, mapping] of Object.entries(config.users ?? {})) {
    if (!Value.Check(uuid, sender)) {
      throw new Error('Federated user mappings require a requesting server UUID');
    }
    const names = new Map(Object.entries(mapping));
    for (const [from, to] of names) {
      if (resolveUserName(from) !== from || resolveUserName(to) !== to) {
        throw new Error('Federated user mappings must use canonical Pimote user names');
      }
    }
    users.set(sender, names);
  }
  return { peers, aliases, users, retryMs: config.retryMs ?? 2000 };
}

/** Only the origin projects a user, regardless of how many relays were involved. */
export function projectUser(users: Users, sender: string, user: string): string {
  return users.get(sender)?.get(user) ?? `remote:${createHash('sha256').update(sender).update(':').update(user).digest('base64url')}`;
}

export function serverId(stateDir: string): string {
  const path = join(stateDir, 'federation-id');
  mkdirSync(stateDir, { recursive: true });
  try {
    writeFileSync(path, `${randomUUID()}\n`, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (!(typeof error === 'object' && error !== null && 'code' in error && error.code === 'EEXIST')) {
      throw error;
    }
  }
  const id = readFileSync(path, 'utf8').trim();
  if (!new RegExp(serverIdPattern).test(id)) {
    throw new Error(`Invalid federation server UUID in ${path}`);
  }
  return id;
}
