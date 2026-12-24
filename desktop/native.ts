import Electrobun, { ApplicationMenu, BrowserView, BrowserWindow, Utils } from 'electrobun/main';
import { installDesktopAlerts } from './alerts';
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

function installMacMenu(actions: Actions, connect: () => void) {
  ApplicationMenu.setApplicationMenu([
    {
      label: 'Pimote',
      submenu: [
        { label: 'Open Local', action: 'local', accelerator: 'Command+Shift+O' },
        { label: 'Connect to Server…', action: 'connect', accelerator: 'Command+O' },
        { type: 'separator' },
        { role: 'close', accelerator: 'Command+W' },
        { label: 'Quit Pimote', action: 'quit', accelerator: 'Command+Q' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo', accelerator: 'Command+Z' },
        { role: 'redo', accelerator: 'Command+Shift+Z' },
        { type: 'separator' },
        { role: 'cut', accelerator: 'Command+X' },
        { role: 'copy', accelerator: 'Command+C' },
        { role: 'paste', accelerator: 'Command+V' },
        { role: 'selectAll', accelerator: 'Command+A' },
      ],
    },
  ]);
  Electrobun.events.on('application-menu-clicked', ({ data }: { data: { action: string } }) => {
    if (data.action === 'local') {
      actions.openLocal();
    }
    if (data.action === 'connect') {
      connect();
    }
    if (data.action === 'quit') {
      actions.quit();
    }
  });
}

type StopChoice = Awaited<ReturnType<DesktopServices['native']['confirmStop']>>;
const shell = 'views://shell/index.html';

export function createNative(actions: Actions): DesktopServices['native'] {
  const windows = new Set<BrowserWindow>();
  let owned: BrowserWindow | undefined;
  let warning: ((choice: StopChoice) => void) | undefined;
  let approved = false;
  function connect(window?: BrowserWindow) {
    if (warning && owned) {
      return focus(owned);
    }
    window?.webview.executeJavascript('window.pimoteShell.showConnect()');
  }
  if (process.platform === 'darwin') {
    installMacMenu(actions, () => connect([...windows].at(-1)));
  }
  Electrobun.events.on('before-quit', (event: { response: { allow: boolean } }) => {
    if (approved) {
      return;
    }
    event.response = { allow: false };
    if (warning && owned) {
      return focus(owned);
    }
    // Release Electrobun's synchronous quit-approval reservation before retrying.
    queueMicrotask(() => actions.quit());
  });
  return {
    open(url, requestClose, embedded) {
      const { origin } = new URL(url);
      const window = new BrowserWindow({
        title: `Pimote — ${origin}`,
        titleBarStyle: process.platform === 'darwin' ? 'hidden' : 'hiddenInset',
        frame: { width: 1200, height: 800 },
        url: shell,
        navigationRules: JSON.stringify(['^*', shell]),
      });
      windows.add(window);
      if (embedded) {
        owned = window;
      }
      const active = () => {
        windows.delete(window);
        windows.add(window);
      };
      const intercept = (event: { response: { allow: boolean } }) => {
        event.response = { allow: false };
        if (warning && owned) {
          return focus(owned);
        }
        void requestClose();
      };
      const keyDown = ({ data }: { data: { keyCode: number; modifiers: number } }) => {
        if (process.platform === 'darwin' || data.keyCode !== (process.platform === 'linux' ? 32 : 79)) {
          return;
        }
        if (data.modifiers === 2) {
          connect(window);
        }
        if (data.modifiers === 3) {
          actions.openLocal();
        }
      };
      const resize = () => window.webview.executeJavascript(`window.pimoteShell.setMaximized(${window.isMaximized()})`);
      // Window commands belong exclusively to the packaged shell, not the server view.
      const command = ({ data: { detail } }: { data: { detail: unknown } }) => {
        switch (detail) {
          case 'ready':
            window.webview.executeJavascript(`window.pimoteShell.start(${JSON.stringify({ url, embedded, platform: process.platform })})`);
            resize();
            break;
          case 'local':
            actions.openLocal();
            break;
          case 'minimize':
            window.minimize();
            break;
          case 'maximize':
            if (window.isMaximized()) {
              window.unmaximize();
            } else {
              window.maximize();
            }
            break;
          case 'close':
            window.requestClose();
            break;
          case 'cancel':
          case 'stop':
          case 'always':
            if (window === owned) {
              warning?.(detail);
            }
            break;
          default:
            if (typeof detail === 'object' && detail && 'connect' in detail && typeof detail.connect === 'string') {
              actions.connect(detail.connect);
            }
        }
      };
      const detach = BrowserView.on('created', (view) => {
        if (view.hostWebviewId !== window.webviewId) {
          return;
        }
        installDesktopAlerts(window, origin, view);
        const theme = ({ data: { detail } }: { data: { detail: unknown } }) => {
          if (detail === 'dark' || detail === 'light') {
            window.webview.executeJavascript(`window.pimoteShell.serverReady('${detail}')`);
          }
        };
        Electrobun.events.on(`host-message-${view.id}`, theme);
        Electrobun.events.once(`close-${window.id}`, () => Electrobun.events.off(`host-message-${view.id}`, theme));
      });
      const channel = `host-message-${window.webviewId}`;
      Electrobun.events.on(channel, command);
      Electrobun.events.on(`focus-${window.id}`, active);
      Electrobun.events.on(`will-close-${window.id}`, intercept);
      Electrobun.events.on(`keyDown-${window.id}`, keyDown);
      Electrobun.events.on(`resize-${window.id}`, resize);
      return {
        focus: () => focus(window),
        destroy() {
          detach();
          windows.delete(window);
          if (window === owned) {
            owned = undefined;
          }
          Electrobun.events.off(channel, command);
          Electrobun.events.off(`focus-${window.id}`, active);
          Electrobun.events.off(`will-close-${window.id}`, intercept);
          Electrobun.events.off(`keyDown-${window.id}`, keyDown);
          Electrobun.events.off(`resize-${window.id}`, resize);
          window.close();
        },
      };
    },
    async confirmStop() {
      if (!owned) {
        return 'cancel';
      }
      focus(owned);
      const result = new Promise<StopChoice>((resolve) => {
        warning = resolve;
      });
      owned.webview.executeJavascript('window.pimoteShell.showStop()');
      try {
        return await result;
      } finally {
        warning = undefined;
      }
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
