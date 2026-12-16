export function qualifyPath(origin: string, path: string): string {
  return origin && path.startsWith('/') ? `/.pimote/${origin}${path}` : path;
}

export function qualifyId(origin: string, id: string): string {
  return origin && id ? `${origin}~${id}` : id;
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
