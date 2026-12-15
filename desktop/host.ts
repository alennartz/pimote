export type Backend = { kind: 'connected'; url: string } | { kind: 'owned'; url: string; exited: Promise<number>; hasActiveWork(): Promise<boolean>; stop(): Promise<void> };

type View = { focus(): void; destroy(): void };
type WindowEntry = { backend: Backend; view: View };

export interface DesktopServices {
  native: {
    open(url: string, requestClose: () => Promise<void>, embedded: boolean): View;
    confirmStop(): Promise<'cancel' | 'stop' | 'always'>;
    error(message: string): void | Promise<void>;
    quit(): void;
  };
  openLocal(): Promise<Backend>;
  warn(): boolean;
  disableWarning(): void;
}

function serverUrl(raw: string): string {
  const url = new URL(raw);
  if (url.hostname.includes('*') || !['http:', 'https:'].includes(url.protocol) || url.href !== `${url.origin}/`) {
    throw new Error('Enter a Pimote server address such as https://pimote.example.com, without credentials or a path.');
  }
  return url.href;
}

export function parseIntent(args: Array<string>): string | null {
  if (args.length === 0) {
    return null;
  }
  if (args.length === 2 && args[0] === '--connect') {
    return serverUrl(args[1]);
  }
  throw new Error('Usage: pimote [--connect <url> | --server]');
}

export function createHost(services: DesktopServices) {
  const { native } = services;
  const windows = new Map<string, WindowEntry>();
  let local: WindowEntry | undefined;
  let quitting = false;
  let launches = 0;
  let queue = Promise.resolve();

  // OS launch, menu and close events can arrive during startup or a confirmation dialog.
  function serialize(action: () => Promise<void>) {
    queue = queue.then(async () => {
      if (quitting) {
        return;
      }
      try {
        await action();
      } catch (error) {
        await native.error(error instanceof Error ? error.message : String(error));
      }
      if (!windows.size && !launches) {
        quitting = true;
        native.quit();
      }
    });
    return queue;
  }

  function forget(key: string, entry: WindowEntry) {
    windows.delete(key);
    if (entry === local) {
      local = undefined;
    }
    entry.view.destroy();
  }

  async function close(entries: Array<[string, WindowEntry]>) {
    for (const [, { backend }] of entries) {
      if (backend.kind !== 'owned') {
        continue;
      }
      if (services.warn() && (await backend.hasActiveWork())) {
        const choice = await native.confirmStop();
        if (choice === 'cancel') {
          return;
        }
        if (choice === 'always') {
          services.disableWarning();
        }
      }
      await backend.stop();
    }
    for (const [key, entry] of entries) {
      forget(key, entry);
    }
  }

  async function open(intent: string | null) {
    if (intent === null && local?.backend.kind === 'owned') {
      return local.view.focus();
    }
    const backend: Backend = intent === null ? await services.openLocal() : { kind: 'connected', url: serverUrl(intent) };
    const key = new URL(backend.url).origin;
    const existing = windows.get(key);
    if (existing) {
      if (backend.kind === 'owned') {
        // A previous external server may have released this port while its window stayed open.
        forget(key, existing);
      } else {
        if (intent === null) {
          local = existing;
        }
        return existing.view.focus();
      }
    }
    try {
      const view = native.open(
        backend.url,
        () =>
          serialize(async () => {
            const current = windows.get(key);
            if (current?.backend === backend) {
              await close([[key, current]]);
            }
          }),
        backend.kind === 'owned',
      );
      const entry = { backend, view };
      windows.set(key, entry);
      if (intent === null) {
        local = entry;
      }
      if (backend.kind === 'owned') {
        void backend.exited.then(() =>
          serialize(async () => {
            if (windows.get(key) !== entry) {
              return;
            }
            forget(key, entry);
            await native.error('The local Pimote server stopped unexpectedly. Reopen the local window to restart it.');
          }),
        );
      }
    } catch (error) {
      if (backend.kind === 'owned') {
        await backend.stop();
      }
      throw error;
    }
  }

  return {
    open(intent: string | null) {
      launches++;
      return serialize(() => {
        launches--;
        return open(intent);
      });
    },
    quit: () => serialize(() => close([...windows])),
  };
}
