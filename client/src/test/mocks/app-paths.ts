export function resolve(path: string, params?: Record<string, string>): string {
  const resolved = Object.entries(params ?? {}).reduce((result, [name, value]) => result.replace(`[${name}]`, value), path);
  return resolved.startsWith('/') ? resolved : `/${resolved}`;
}
