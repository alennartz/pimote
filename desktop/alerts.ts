import Electrobun, { Utils } from 'electrobun/main';
import type { BrowserView, BrowserWindow } from 'electrobun/main';
import { randomUUID } from 'node:crypto';

const labels = {
  idle: 'Session finished',
  interaction: 'Your input is needed',
  download: 'Download ready',
};

export function installDesktopAlerts(window: BrowserWindow, origin: string, view: BrowserView) {
  const channel = `host-message-${view.id}`;
  const prefix = randomUUID() + ':';
  const notify = ({ data: { detail } }: { data: { detail: unknown } }) => {
    if (!detail || typeof detail !== 'object' || !('type' in detail) || detail.type !== 'session-alert') {
      return;
    }
    if (!('notificationId' in detail) || typeof detail.notificationId !== 'number' || !Number.isSafeInteger(detail.notificationId)) {
      return;
    }
    if (!('reason' in detail) || (detail.reason !== 'idle' && detail.reason !== 'interaction' && detail.reason !== 'download')) {
      return;
    }
    const workspace = 'workspace' in detail && typeof detail.workspace === 'string' ? detail.workspace.slice(0, 100).replaceAll(/[\p{C}<>]/gu, '') : '';
    try {
      Utils.showNotification({
        id: prefix + detail.notificationId,
        title: labels[detail.reason],
        body: workspace ? `${origin} · ${workspace}` : origin,
      });
    } catch (error) {
      console.warn('Could not display desktop alert:', error);
    }
  };
  Electrobun.events.on(channel, notify);
  const stop = Utils.onNotificationClick(({ id }) => {
    if (!id.startsWith(prefix)) {
      return;
    }
    const notificationId = Number(id.slice(prefix.length));
    if (!Number.isSafeInteger(notificationId)) {
      return;
    }
    if (window.isMinimized()) {
      window.unminimize();
    }
    window.activate();
    view.executeJavascript(`window.dispatchEvent(new CustomEvent('pimote-alert-click',{detail:${notificationId}}))`);
  });
  Electrobun.events.once(`close-${window.id}`, () => {
    Electrobun.events.off(channel, notify);
    stop();
  });
}
