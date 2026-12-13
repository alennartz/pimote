/** Pi validates and coerces the remaining fields after preparation. */
export function omitBlank<T>(...keys: Array<keyof T & string>) {
  const optional = new Set<string>(keys);
  return (args: unknown): T => {
    if (args && typeof args === 'object' && !Array.isArray(args)) {
      args = Object.fromEntries(Object.entries(args).filter(([key, value]) => !(optional.has(key) && typeof value === 'string' && !value.trim())));
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The Pi hook requires the post-validation type before validation.
    return args as T;
  };
}
