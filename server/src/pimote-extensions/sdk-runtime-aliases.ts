import { fileURLToPath } from 'node:url';

/**
 * Map every `@pimote/sdk` specifier to pimote's own SDK copy, so user modules
 * always run against the runtime's SDK and never one they bundled themselves.
 * Keys must list each export subpath: jiti matches aliases per specifier.
 * Aliases stay partial when a specifier does not resolve (for example a
 * workspace checkout whose SDK dist is not built yet); those specifiers then
 * fall back to ordinary Node resolution.
 */
interface SdkRuntimeAliasMap {
  [specifier: string]: string;
}

export function sdkRuntimeAliases(additionalSpecifiers: ReadonlyArray<string> = []): SdkRuntimeAliasMap {
  const specifiers = ['@pimote/sdk', '@pimote/sdk/panels', '@pimote/sdk/activity', '@pimote/sdk/workspaces', ...additionalSpecifiers];
  const aliases: SdkRuntimeAliasMap = {};
  for (const specifier of specifiers) {
    try {
      aliases[specifier] = fileURLToPath(import.meta.resolve(specifier));
    } catch {
      // Leave this specifier to ordinary Node resolution.
    }
  }
  return aliases;
}
