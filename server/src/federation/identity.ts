/** A gateway projects remote paths and IDs. The final client hop only
 * qualifies local conversation IDs; paths, task IDs and remote IDs stay put. */
export type Projection = string | { localId: string };

export function remoteOrigin(origin: Projection): string {
  return typeof origin === 'string' ? origin : '';
}

export function qualifyPath(origin: Projection, path: string): string {
  return remoteOrigin(origin) && path.startsWith('/') ? `/.pimote/${origin}${path}` : path;
}

export function qualifyId(origin: Projection, id: string): string {
  if (typeof origin !== 'string') {
    return originOf(id) ? id : qualifyId(origin.localId, id);
  }
  return origin && id ? `${origin}~${id}` : id;
}

export function localConversationId(serverId: string, id: string): string {
  const native = id.startsWith(`${serverId}~`) ? id.slice(serverId.length + 1) : id;
  if (!native || native.includes('~') || native.includes('/')) {
    throw new Error('Expected a local conversation ID');
  }
  return native;
}

export function originOf(value: unknown): string {
  if (typeof value !== 'string') {
    return '';
  }
  const match = /^(?:\/\.pimote\/([\da-f-]{36})\/|([\da-f-]{36})~)/i.exec(value);
  return match?.[1] ?? match?.[2] ?? '';
}

export function unqualify(origin: string, value: string): string {
  if (!origin) {
    return value;
  }
  const prefix = value.startsWith('/') ? `/.pimote/${origin}` : `${origin}~`;
  return value.startsWith(prefix) ? value.slice(prefix.length) : value;
}
