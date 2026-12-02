export function svgScriptPolicy(contentType: string): string | undefined {
  const mimeType = contentType.split(';', 1)[0].trim().toLowerCase();
  return mimeType.startsWith('image/') && mimeType.endsWith('+xml') ? "script-src 'none'" : undefined;
}
