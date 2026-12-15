import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type as T } from 'typebox';
import type { Static } from 'typebox';
import { Value } from 'typebox/value';
import { resolveUserName } from '../user-profiles.js';

const token = T.String({ pattern: '^[!-~]+$' });
const upstream = T.Object({ url: T.String(), token }, { additionalProperties: false });
const incoming = T.Object({ token, users: T.Optional(T.Record(T.String(), T.String())) }, { additionalProperties: false });
const configSchema = T.Object(
  {
    upstreams: T.Optional(T.Array(upstream)),
    incoming: T.Optional(T.Array(incoming)),
    retryMs: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
    pollMs: T.Optional(T.Integer({ minimum: 1, maximum: 2_147_483_647 })),
  },
  { additionalProperties: false },
);

export type FederationConfig = Static<typeof configSchema>;
export type Peer = Static<typeof upstream>;

export function readFederation(path: string): FederationConfig {
  const raw = readFileSync(path, 'utf8');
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
    throw new Error('Invalid federation config: expected upstreams [{url, token}], incoming [{token, users?}], and optional pollMs');
  }
  return config;
}

export function parseFederation(raw: FederationConfig) {
  const config = checkConfig(raw);
  const peers = (config.upstreams ?? []).map(({ url, token }) => {
    const origin = URL.parse(url);
    if (!origin || !['http:', 'https:'].includes(origin.protocol) || origin.href !== `${origin.origin}/`) {
      throw new Error('Federation upstream url must be an HTTP(S) origin');
    }
    return { url: origin.origin, token };
  });
  const links = config.incoming ?? [];
  if (new Set(links.map(({ token }) => token)).size !== links.length) {
    throw new Error('Duplicate incoming federation token');
  }
  const incoming = links.map(({ token, users }) => {
    const mappings = new Map(Object.entries(users ?? {}));
    for (const [from, to] of mappings) {
      if (resolveUserName(from) !== from || resolveUserName(to) !== to) {
        throw new Error('Federated user mappings must use canonical Pimote user names');
      }
    }
    return { secret: Buffer.from(token), mappings };
  });
  return {
    peers,
    retryMs: config.retryMs ?? config.pollMs ?? 2000,
    accept(this: void, token: string, user: string): string | undefined {
      const presented = Buffer.from(token);
      const link = incoming.find(({ secret }) => secret.length === presented.length && timingSafeEqual(secret, presented));
      if (!link) {
        return undefined;
      }
      const name = resolveUserName(user);
      return link.mappings.get(name) ?? `remote:${createHmac('sha256', link.secret).update(name).digest('base64url')}`;
    },
  };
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
