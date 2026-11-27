export const DEFAULT_APP_NAME = 'Pimote';

/** The configured app name, trimmed; falls back to the default when absent or blank. */
export function resolveAppName(config: { appName?: string }): string {
  const name = config.appName?.trim();
  return name ? name : DEFAULT_APP_NAME;
}

function escapeHtmlAttribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

/** Replace the `content` of `<meta name="…">` in an HTML document. No-op if that meta is absent. */
export function setMetaContent(html: string, metaName: string, content: string): string {
  const tagPattern = new RegExp(`<meta\\b[^>]*\\bname="${metaName}"[^>]*>`, 'i');
  const tag = html.match(tagPattern)?.[0];
  if (!tag) {
    return html;
  }
  const escaped = escapeHtmlAttribute(content);
  const updated = /\bcontent="/.test(tag) ? tag.replace(/\bcontent="[^"]*"/, `content="${escaped}"`) : tag.replace(/\s*\/?>$/, (closing) => ` content="${escaped}"${closing}`);
  return html.replace(tagPattern, () => updated);
}

interface ManifestPatchTarget {
  name?: unknown;
  short_name?: unknown;
  background_color?: unknown;
  theme_color?: unknown;
}

function isManifestObject(value: unknown): value is ManifestPatchTarget {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const BRANDED_META_NAMES = ['application-name', 'apple-mobile-web-app-title'] as const;

/** Rewrite every branded value in the HTML shell to the configured app name. */
export function applyAppNameToHtml(html: string, appName: string): string {
  let out = html;
  for (const metaName of BRANDED_META_NAMES) {
    out = setMetaContent(out, metaName, appName);
  }
  return out;
}

function withParsedManifestObject(raw: string, apply: (manifest: ManifestPatchTarget) => void): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return raw;
  }
  if (!isManifestObject(parsed)) {
    return raw;
  }
  apply(parsed);
  return JSON.stringify(parsed);
}

/** Rewrite the PWA manifest's name fields to the configured app name. */
export function applyAppNameToManifest(raw: string, appName: string): string {
  return withParsedManifestObject(raw, (manifest) => {
    manifest.name = appName;
    manifest.short_name = appName;
  });
}

/** Rewrite the PWA manifest's launch colors to the default theme background. */
export function applyDefaultThemeColorsToManifest(raw: string, background: string): string {
  return withParsedManifestObject(raw, (manifest) => {
    manifest.background_color = background;
    manifest.theme_color = background;
  });
}
