import { isObject } from '#lib/wire-guards.js';

export interface FederationStatus {
  id: string;
  name: string;
  peers: Array<{
    id: string;
    name: string;
    connection: 'dial' | 'listen';
    online: boolean;
    share: 'none' | 'local' | 'everything';
    allowReshare: boolean;
    shareManager?: boolean;
    allowMessages?: boolean;
    import: boolean;
  }>;
  origins: Array<{ id: string; name: string; path: Array<string> | null; alternatives: Array<Array<string>> }>;
  issues: Array<string>;
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function isStatus(data: unknown): data is FederationStatus {
  return (
    isObject(data) &&
    'id' in data &&
    typeof data.id === 'string' &&
    'name' in data &&
    typeof data.name === 'string' &&
    'issues' in data &&
    strings(data.issues) &&
    'peers' in data &&
    Array.isArray(data.peers) &&
    data.peers.every(
      (peer: unknown) =>
        isObject(peer) &&
        'id' in peer &&
        typeof peer.id === 'string' &&
        'name' in peer &&
        typeof peer.name === 'string' &&
        'connection' in peer &&
        (peer.connection === 'dial' || peer.connection === 'listen') &&
        'online' in peer &&
        typeof peer.online === 'boolean' &&
        'share' in peer &&
        (peer.share === 'none' || peer.share === 'local' || peer.share === 'everything') &&
        'allowReshare' in peer &&
        typeof peer.allowReshare === 'boolean' &&
        (!('shareManager' in peer) || typeof peer.shareManager === 'boolean') &&
        (!('allowMessages' in peer) || typeof peer.allowMessages === 'boolean') &&
        'import' in peer &&
        typeof peer.import === 'boolean',
    ) &&
    'origins' in data &&
    Array.isArray(data.origins) &&
    data.origins.every(
      (origin: unknown) =>
        isObject(origin) &&
        'id' in origin &&
        typeof origin.id === 'string' &&
        'name' in origin &&
        typeof origin.name === 'string' &&
        'path' in origin &&
        (origin.path === null || strings(origin.path)) &&
        'alternatives' in origin &&
        Array.isArray(origin.alternatives) &&
        origin.alternatives.every(strings),
    )
  );
}

export async function fetchFederationStatus(signal: AbortSignal): Promise<FederationStatus | null> {
  const response = await fetch('/_federation/status', { signal, cache: 'no-store' });
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Federation status unavailable (${response.status}).`);
  }
  const data: unknown = await response.json();
  if (!isStatus(data)) {
    throw new Error('Invalid federation status.');
  }
  return data;
}
