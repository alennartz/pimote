import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Tray, Utils } from 'electrobun/main';
import type { DesktopServices } from './host';

interface Actions {
  openLocal(): void;
  connect(url: string): void;
  quit(): void;
}

function focus(window: BrowserWindow) {
  if (window.isMinimized()) {
    window.unminimize();
  }
  window.activate();
}

function serverWindow(url: string, embedded: boolean) {
  const { origin } = new URL(url);
  const options = {
    sandbox: true,
    allowedProtocols: { views: false, appData: false },
    // Electrobun evaluates globs in order, with the last match winning.
    navigationRules: JSON.stringify(['^*', `${origin}/*`]),
  };
  const window = new BrowserWindow({
    ...options,
    title: `Pimote — ${origin}`,
    frame: { width: 1200, height: 800 },
    url: embedded ? null : url,
  });
  if (embedded) {
    // BrowserWindow doesn't forward partition. Keep loopback session cookies out
    // of other connections, even those on another port of the same hostname.
    try {
      window.webview.remove();
      const { width, height } = window.frame;
      const view = new BrowserView({ ...options, windowId: window.id, frame: { x: 0, y: 0, width, height }, partition: 'pimote-embedded', url });
      window.webviewId = view.id;
    } catch (error) {
      window.close();
      throw error;
    }
  }
  return window;
}

function promptWindow(title: string, form: string) {
  const dialog = new BrowserWindow({
    title,
    frame: { width: 480, height: 230 },
    sandbox: true,
    allowedProtocols: { views: false, appData: false },
    navigationRules: JSON.stringify(['^*', 'about:blank']),
    html: `<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'">
        <style>
          :root { color-scheme: light dark; font: 15px system-ui }
          body { margin: 22px } input, button { font: inherit; padding: 7px }
          input[type=url] { display: block; box-sizing: border-box; width: 100%; margin-top: 8px }
          footer { text-align: right; margin-top: 18px } button { min-width: 88px }
        </style>
        <form>${form}</form>
        <script>
          const cancel = () => window.__electrobunSendToHost(null);
          document.querySelector('button[type=button]').onclick = cancel;
          document.onkeydown = e => { if (e.key === 'Escape') cancel() };
          document.querySelector('form').onsubmit = e => {
            e.preventDefault();
            const input = document.querySelector('input');
            window.__electrobunSendToHost(input.type === 'checkbox' ? input.checked : input.value);
          };
        </script>`,
  });
  // Only local prompts have a host-message listener, never a server page.
  const channel = `host-message-${dialog.webviewId}`;
  const result = new Promise<unknown>((resolve) => {
    const submit = ({ data }: { data: { detail: unknown } }) => {
      resolve(data.detail);
      dialog.close();
    };
    Electrobun.events.once(channel, submit);
    Electrobun.events.once(`close-${dialog.id}`, () => {
      Electrobun.events.off(channel, submit);
      resolve(null);
    });
  });
  return { dialog, result };
}

function installMenu(actions: Actions) {
  let prompt: BrowserWindow | undefined;
  async function connect() {
    if (prompt) {
      return focus(prompt);
    }
    const { dialog, result } = promptWindow(
      'Connect to Pimote',
      `
      <label>Pimote server address<input type="url" required autofocus autocomplete="off" placeholder="https://pimote.example.com"></label>
      <footer><button type="button">Cancel</button> <button>Connect</button></footer>`,
    );
    prompt = dialog;
    const url = await result;
    prompt = undefined;
    if (typeof url === 'string') {
      actions.connect(url);
    }
  }

  const local = { type: 'normal', label: 'Open Local', action: 'local' } as const;
  const remote = { type: 'normal', label: 'Connect to Server…', action: 'connect' } as const;
  const quit = { type: 'normal', label: 'Quit Pimote', action: 'quit' } as const;
  const select = ({ data }: { data: { action: string } }) => {
    if (data.action === 'local') {
      actions.openLocal();
    }
    if (data.action === 'connect') {
      void connect();
    }
    if (data.action === 'quit') {
      actions.quit();
    }
  };
  // Electrobun's GTK backend has tray menus but no application menu.
  if (process.platform === 'linux') {
    const tray = new Tray({ title: 'Pimote', image: 'utilities-terminal' });
    tray.setMenu([local, remote, { type: 'separator' }, quit]);
    Electrobun.events.on('tray-clicked', select);
    Electrobun.events.on('keyDown', ({ data }: { data: { keyCode: number; modifiers: number } }) => {
      // GTK reports hardware keycodes (O = 32); Ctrl = 2, Shift = 1.
      if (data.keyCode !== 32) {
        return;
      }
      if (data.modifiers === 2) {
        void connect();
      }
      if (data.modifiers === 3) {
        actions.openLocal();
      }
    });
    return;
  }
  ApplicationMenu.setApplicationMenu([
    {
      label: 'Pimote',
      submenu: [
        { ...local, accelerator: 'CommandOrControl+Shift+O' },
        { ...remote, accelerator: 'CommandOrControl+O' },
        { type: 'separator' },
        { role: 'close', accelerator: 'CommandOrControl+W' },
        { ...quit, accelerator: 'CommandOrControl+Q' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', accelerator: 'CommandOrControl+Z' },
        { role: 'redo', accelerator: 'CommandOrControl+Shift+Z' },
        { type: 'separator' },
        { role: 'cut', accelerator: 'CommandOrControl+X' },
        { role: 'copy', accelerator: 'CommandOrControl+C' },
        { role: 'paste', accelerator: 'CommandOrControl+V' },
        { role: 'selectAll', accelerator: 'CommandOrControl+A' },
      ],
    },
  ]);
  Electrobun.events.on('application-menu-clicked', select);
}

export function createNative(actions: Actions): DesktopServices['native'] {
  let warning: BrowserWindow | undefined;
  let approved = false;
  installMenu({ ...actions, quit: () => (warning ? focus(warning) : actions.quit()) });
  Electrobun.events.on('before-quit', (event: { response: { allow: boolean } }) => {
    if (approved) {
      return;
    }
    event.response = { allow: false };
    if (warning) {
      return focus(warning);
    }
    // Release Electrobun's synchronous quit-approval reservation before retrying.
    queueMicrotask(() => actions.quit());
  });
  return {
    open(url, requestClose, embedded) {
      const window = serverWindow(url, embedded);
      const channel = `will-close-${window.id}`;
      const intercept = (event: { response: { allow: boolean } }) => {
        event.response = { allow: false };
        if (warning) {
          return focus(warning);
        }
        void requestClose();
      };
      Electrobun.events.on(channel, intercept);
      return {
        focus: () => focus(window),
        destroy() {
          Electrobun.events.off(channel, intercept);
          window.close();
        },
      };
    },
    async confirmStop() {
      const { dialog, result } = promptWindow(
        'Stop the local Pimote server?',
        `
        <strong>Stop the local Pimote server?</strong>
        <p>Closing this window will interrupt active work on this server.</p>
        <label><input type="checkbox"> Don’t ask again</label>
        <footer><button type="button" autofocus>Cancel</button> <button>Stop Server</button></footer>`,
      );
      warning = dialog;
      const checked = await result;
      warning = undefined;
      return checked === true ? 'always' : checked === false ? 'stop' : 'cancel';
    },
    async error(message) {
      await Utils.showMessageBox({ type: 'error', title: 'Pimote', message });
    },
    quit() {
      approved = true;
      Utils.quit();
    },
  };
}
