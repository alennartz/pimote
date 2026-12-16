import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { join } from 'node:path';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { resolveUserName } from '../user-profiles.js';

const upstream = T.Object(
  {
    url: T.String(),
    users: T.Optional(T.Record(T.String(), T.String())),
    headers: T.Optional(T.Record(T.String(), T.String())),
  },
  { additionalProperties: false },
);
const configSchema = T.Object(
  {
    upstreams: T.Optional(T.Array(upstream)),
    retryMs: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
    pollMs: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  },
  { additionalProperties: false },
);

export type FederationConfig = Static<typeof configSchema>;
export type Peer = { url: string; headers: Readonly<Record<string, string>>; users: ReadonlyMap<string, string> };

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
    throw new Error('Invalid federation config: expected upstreams [{url, users?, headers?}] and optional retryMs');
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

export function parseFederation(raw: FederationConfig) {
  const config = checkConfig(raw);
  const peers = (config.upstreams ?? []).map(({ url, users, headers }) => {
    const origin = URL.parse(url);
    if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
      throw new Error('Federation upstream url must be an HTTP(S) origin');
    }
    const mappings = new Map(Object.entries(users ?? {}));
    for (const [from, to] of mappings) {
      if (resolveUserName(from) !== from || resolveUserName(to) !== to) {
        throw new Error('Federated user mappings must use canonical Pimote user names');
      }
    }
    return { url: origin.origin, headers: peerHeaders(headers), users: mappings };
  });
  return { peers, retryMs: config.retryMs ?? config.pollMs ?? 2000 };
}

/** Unmapped users get a separate, stable name per sending server. */
export function projectUser(peer: Peer, sender: string, user: string): string {
  return peer.users.get(user) ?? `remote:${createHash('sha256').update(sender).update(':').update(user).digest('base64url')}`;
}

export const serverIdPattern = '^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$';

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
