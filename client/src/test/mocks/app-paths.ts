export function resolve(path: string, params?: Record<string, string>): string {
  if (!params) {
    return path;
  }
  return Object.entries(params).reduce((result, [name, value]) => result.replace(`[${name}]`, value), path);
}
