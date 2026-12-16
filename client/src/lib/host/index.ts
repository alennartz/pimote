import type { NotificationStateEvent } from '@pimote/shared';
import { hostConfig } from './bootstrap.js';
import type { HostConfig } from './bootstrap.js';

export interface NativeCallState {
  phase: 'idle' | 'connecting' | 'connected' | 'busy';
  callId: string | null;
  sessionId: string | null;
  startedAt: number | null;
  muted: boolean;
  error?: string;
}

type CallListener = (state: NativeCallState | null) => void;
interface FocusState {
  focused: boolean;
  ready: boolean;
  sessionIds: Array<string>;
  dirty: boolean;
}

type Command =
  | { type: 'ready'; version: 1 }
  | { type: 'servers' }
  | ({ type: 'focus' } & FocusState)
  | { type: 'notificationState'; state: NotificationStateEvent }
  | { type: 'callStart'; sessionId: string }
  | { type: 'callMute'; callId: string; muted: boolean }
  | { type: 'callShow' | 'callEnd'; callId: string }
  | { type: 'download'; href: string; filename: string }
  | { type: 'openExternal'; url: string };

interface HostEvents {
  notification(intent: { sessionId: string; workspacePath: string; openDownloads: boolean }): void;
  push(sessionId: string): void;
  share(images: Array<string>): void;
}

interface Candidate {
  type?: unknown;
  sessionId?: unknown;
  workspacePath?: unknown;
  openDownloads?: unknown;
  payload?: unknown;
  images?: unknown;
  phase?: unknown;
  callId?: unknown;
  startedAt?: unknown;
  muted?: unknown;
  error?: unknown;
}

function isCandidate(value: unknown): value is Candidate {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCall(value: Candidate): value is NativeCallState {
  return (
    (value.phase === 'idle' || value.phase === 'connecting' || value.phase === 'connected' || value.phase === 'busy') &&
    (value.sessionId === null || typeof value.sessionId === 'string') &&
    (value.callId === null || typeof value.callId === 'string') &&
    (value.startedAt === null || (typeof value.startedAt === 'number' && Number.isSafeInteger(value.startedAt))) &&
    typeof value.muted === 'boolean' &&
    (value.error === undefined || typeof value.error === 'string')
  );
}

function isSharedImage(value: unknown): value is string {
  return typeof value === 'string' && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z\d+/]+=*$/u.test(value);
}

class AndroidHost {
  readonly compatible: boolean;
  readonly voice;
  readonly canPickServer: boolean;
  private readonly notifications: boolean;
  readonly unavailable: string;
  private readonly config: HostConfig | null;
  private readonly listeners = new Set<CallListener>();
  private call: NativeCallState | null = null;
  private receiver: HostConfig['port']['onmessage'] = null;

  constructor(config: HostConfig | 'incompatible') {
    this.config = config === 'incompatible' ? null : config;
    this.compatible = this.config !== null;
    this.canPickServer = this.config?.capabilities.has('servers') ?? false;
    this.notifications = this.config?.capabilities.has('notifications') ?? false;
    const features = { servers: 'server switching', notifications: 'notifications', calls: 'calls', downloads: 'downloads', share: 'image sharing', external: 'external links' };
    this.unavailable = Object.entries(features)
      .filter(([key]) => !this.config?.capabilities.has(key))
      .map(([, label]) => label)
      .join(', ');
    this.voice = this.config?.capabilities.has('calls')
      ? {
          subscribe: (listener: CallListener) => {
            this.listeners.add(listener);
            listener(this.call);
            return () => {
              this.listeners.delete(listener);
            };
          },
          start: (sessionId: string) => this.post({ type: 'callStart', sessionId }),
          show: (callId: string) => this.post({ type: 'callShow', callId }),
          mute: (callId: string, muted: boolean) => this.post({ type: 'callMute', callId, muted }),
          hangUp: (callId: string) => this.post({ type: 'callEnd', callId }),
        }
      : null;
  }

  start(events: HostEvents): () => void {
    const port = this.config?.port;
    if (!port) {
      throw new Error('Incompatible Pimote host');
    }
    const receive = (event: MessageEvent<unknown>) => {
      if (this.receiver !== receive || typeof event.data !== 'string') {
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (isCandidate(message)) {
        this.deliver(message, events);
      }
    };
    const stop = () => {
      if (this.receiver !== receive) {
        return;
      }
      port.onmessage = null;
      this.receiver = null;
      this.call = null;
      for (const listener of this.listeners) {
        listener(null);
      }
      document.removeEventListener('click', this.interceptLink, true);
      window.removeEventListener('pagehide', stop);
    };
    this.receiver = receive;
    port.onmessage = receive;
    document.addEventListener('click', this.interceptLink, true);
    window.addEventListener('pagehide', stop);
    this.post({ type: 'ready', version: 1 });
    return stop;
  }

  private deliver(message: Candidate, events: HostEvents): void {
    switch (message.type) {
      case 'notification': {
        const { sessionId, workspacePath, openDownloads } = message;
        if (this.notifications && typeof sessionId === 'string' && sessionId && typeof workspacePath === 'string' && workspacePath) {
          events.notification({ sessionId, workspacePath, openDownloads: openDownloads === true });
        }
        break;
      }
      case 'push': {
        const { payload } = message;
        if (
          this.notifications &&
          payload &&
          typeof payload === 'object' &&
          'user' in payload &&
          payload.user === this.config?.user &&
          'sessionId' in payload &&
          typeof payload.sessionId === 'string' &&
          payload.sessionId
        ) {
          events.push(payload.sessionId);
        }
        break;
      }
      case 'share': {
        const { images } = message;
        if (this.config?.capabilities.has('share') && Array.isArray(images) && images.length && images.every(isSharedImage)) {
          events.share(images);
        }
        break;
      }
      case 'call':
        if (this.voice && isCall(message)) {
          this.call = message;
          for (const listener of this.listeners) {
            listener(message);
          }
        }
        break;
    }
  }

  private post(command: Command): void {
    if (this.receiver) {
      this.config?.port.postMessage(JSON.stringify(command));
    }
  }

  openServers(): void {
    if (this.canPickServer) {
      this.post({ type: 'servers' });
    }
  }

  focus(state: FocusState): void {
    this.post({ type: 'focus', ...state });
  }

  reconcile(state: NotificationStateEvent): void {
    if (this.notifications && state.user === this.config?.user) {
      this.post({ type: 'notificationState', state });
    }
  }

  openExternal(href: string): void {
    if (!this.config?.capabilities.has('external') || !URL.canParse(href, location.href)) {
      return;
    }
    const url = new URL(href, location.href);
    if (url.protocol === 'https:' || url.protocol === 'http:') {
      this.post({ type: 'openExternal', url: url.href });
    }
  }

  // Capture before SvelteKit and before a browser navigation can claim a one-shot offer.
  private readonly interceptLink = (event: MouseEvent) => {
    const link = event.composedPath().find((node): node is HTMLAnchorElement => 'localName' in node && node.localName === 'a' && 'href' in node && typeof node.href === 'string');
    if (!link?.href) {
      return;
    }
    if (link.origin === location.origin && link.pathname.startsWith('/d/')) {
      event.preventDefault();
      if (this.config?.capabilities.has('downloads') && /^\/d\/(?:~[\w.-]+\/)?[\w-]+$/u.test(link.pathname) && !link.search && !link.hash) {
        this.post({ type: 'download', href: link.pathname, filename: link.download || 'download' });
      }
    } else if (link.target === '_blank' || link.origin !== location.origin || link.pathname.startsWith('/s/')) {
      event.preventDefault();
      this.openExternal(link.href);
    }
  };
}

export const androidHost = hostConfig ? new AndroidHost(hostConfig) : null;
