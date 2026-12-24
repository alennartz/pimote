const storageKey = 'pimote:latest-browser-error';
let fallback: string | null = null;

function diagnosticText(value: string, limit: number): string {
  return value.slice(0, limit).replaceAll(/https?:\/\/[^\s)<>"']+/g, (match) => {
    try {
      const url = new URL(match);
      return `${url.origin}${url.pathname}`;
    } catch {
      return '[URL omitted]';
    }
  });
}

export function recordBrowserError({ error, status, route, version }: { error: unknown; status: number; route: string | null; version: string }): void {
  const cause = error instanceof Error ? error : null;
  const message = cause ? `${cause.name}: ${cause.message}` : typeof error === 'string' ? error : 'No exception message';
  const report = [
    `Pimote browser error (${status})`,
    `Time: ${new Date().toISOString()}`,
    `Build: ${version}`,
    `Route: ${route ?? '(unknown)'}`,
    `Browser: ${navigator.userAgent}`,
    '',
    diagnosticText(message, 1000),
    ...(cause?.stack ? ['', diagnosticText(cause.stack, 7000)] : []),
  ].join('\n');
  try {
    localStorage.setItem(storageKey, report);
    fallback = null;
  } catch {
    fallback = report;
  }
}

export function readBrowserError(): string | null {
  if (fallback !== null) {
    return fallback;
  }
  try {
    return localStorage.getItem(storageKey);
  } catch {
    return null;
  }
}

export function clearBrowserError(): void {
  fallback = null;
  try {
    localStorage.removeItem(storageKey);
  } catch {
    // Clearing the in-memory copy still works when storage is blocked.
  }
}
