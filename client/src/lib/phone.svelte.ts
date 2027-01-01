import type { CallTarget, NotificationStateEvent } from '@pimote/shared';
import type { PhoneCall } from './phone-call.js';
import type { PhoneSettings, PhoneSettingsAction } from './phone-settings.js';
import { isObject } from './wire-guards.js';
import { userIdentity } from './stores/user-identity.svelte.js';

declare global {
  interface Window {
    pendingPhone?: MessageEvent;
    pimotePhone?: (event: MessageEvent) => void;
  }
}

interface Snapshot {
  call: PhoneCall;
  settings: PhoneSettings;
}

function isSnapshot(value: unknown): value is Snapshot {
  if (!isObject(value) || !('settings' in value) || !isObject(value.settings) || !('call' in value) || !isObject(value.call)) {
    return false;
  }
  const { settings, call } = value;
  return (
    'user' in settings &&
    typeof settings.user === 'string' &&
    'access' in settings &&
    (settings.access === 'network' || settings.access === 'signedIn' || settings.access === 'signedOut') &&
    'current' in settings &&
    typeof settings.current === 'boolean' &&
    (!('siteCalls' in settings) || typeof settings.siteCalls === 'boolean') &&
    'permission' in settings &&
    typeof settings.permission === 'boolean' &&
    'notifications' in settings &&
    typeof settings.notifications === 'boolean' &&
    'notificationStatus' in settings &&
    typeof settings.notificationStatus === 'string' &&
    'watch' in settings &&
    (settings.watch === null || typeof settings.watch === 'string') &&
    'phase' in call &&
    (call.phase === 'idle' || call.phase === 'binding' || call.phase === 'connecting' || call.phase === 'connected' || call.phase === 'ending') &&
    'id' in call &&
    (call.phase === 'idle' ? call.id === null : typeof call.id === 'string') &&
    'conversationId' in call &&
    (call.conversationId === null || typeof call.conversationId === 'string') &&
    'startedAt' in call &&
    (call.startedAt === null || typeof call.startedAt === 'number') &&
    'micMuted' in call &&
    typeof call.micMuted === 'boolean' &&
    'queue' in call &&
    typeof call.queue === 'boolean' &&
    'held' in call &&
    typeof call.held === 'boolean' &&
    'systemMuted' in call &&
    typeof call.systemMuted === 'boolean' &&
    'route' in call &&
    (call.route === null || typeof call.route === 'string') &&
    'routes' in call &&
    Array.isArray(call.routes) &&
    call.routes.every((route) => typeof route === 'string') &&
    (!('errorId' in call) || typeof call.errorId === 'string') &&
    'lastError' in call &&
    (call.lastError === null || typeof call.lastError === 'string')
  );
}

// This hint can only disable browser calling. It never authorizes a phone action.
function launchedByAndroid(): boolean {
  if (typeof window === 'undefined') {
    return false;
  }
  const launched = new URLSearchParams(location.search).get('pimoteAndroid') === '1' || /^android-app:\/\/com\.pimote\.android(?:\.debug)?(?:\/|$)/.test(document.referrer);
  try {
    if (launched) {
      sessionStorage.setItem('pimoteAndroid', '1');
    }
    return launched || sessionStorage.getItem('pimoteAndroid') === '1';
  } catch {
    return launched;
  }
}

export class Phone {
  private readonly androidLaunch = launchedByAndroid();

  get requiresNativeCall() {
    return this.androidLaunch || !!this.port;
  }

  private snapshot = $state.raw<Snapshot | null>(null);
  private dismissedCallError = $state.raw<PhoneCall | null>(null);
  private port?: MessagePort;
  private channel?: string;
  private debug = false;
  private pending?: { request: string; timer: ReturnType<typeof setTimeout> };
  private failure = $state<'call' | 'settings' | null>(null);

  get connected() {
    return this.snapshot !== null;
  }

  get settings() {
    const settings = this.snapshot?.settings;
    return settings && this.failure === 'settings' ? { ...settings, error: 'Could not reach Android. Reopen Pimote and try again.' } : (settings ?? null);
  }

  get call() {
    const call = this.snapshot?.call;
    if (!call) {
      return null;
    }
    if (this.failure === 'call') {
      return { ...call, lastError: 'phone_unreachable' };
    }
    const dismissed = this.dismissedCallError;
    if (dismissed && call.errorId === dismissed.errorId && call.id === dismissed.id && call.lastError === dismissed.lastError) {
      return { ...call, lastError: null };
    }
    return call;
  }

  dismissCallError() {
    if (this.failure === 'call') {
      this.failure = null;
    }
    if (this.snapshot?.call.lastError) {
      this.dismissedCallError = this.snapshot.call;
    }
  }

  private clearRequest() {
    clearTimeout(this.pending?.timer);
    this.pending = undefined;
    this.failure = null;
  }

  // Posting to a detached MessagePort succeeds silently. Require Android to
  // acknowledge dispatch; never retry a call through the browser.
  private request(port: MessagePort, action: string, data: { id?: string; muted?: boolean; route?: string; conversationId?: string; queue?: boolean; enabled?: boolean }) {
    this.clearRequest();
    // Older Android builds don't identify failures between consecutive attempts.
    if (!this.dismissedCallError?.errorId && (action === 'call.start' || action === 'call.abort')) {
      this.dismissedCallError = null;
    }
    const request = crypto.randomUUID();
    const timer = setTimeout(() => {
      this.pending = undefined;
      this.failure = action.startsWith('call.') ? 'call' : 'settings';
    }, 6000);
    this.pending = { request, timer };
    port.postMessage(JSON.stringify({ channel: this.channel, action, data, request }));
    return request;
  }

  attach(event: MessageEvent) {
    // Chrome can serialize its android-app: source as an opaque origin. Only the
    // browser's source-less transfer is accepted, never a frame or opener.
    if (event.source !== null || !event.ports[0]) {
      return;
    }
    const expected = `android-app://${location.hostname}`;
    if (![location.origin, 'null', '', expected, `${expected}/com.pimote.android`, `${expected}/com.pimote.android.debug`].includes(event.origin)) {
      return;
    }
    const port = event.ports[0];
    port.onmessage = ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== 'string') {
        return;
      }
      let message: unknown;
      try {
        message = JSON.parse(data);
      } catch {
        return;
      }
      if (!isObject(message) || !('pimote' in message) || message.pimote !== 1 || !('channel' in message) || typeof message.channel !== 'string' || !('type' in message)) {
        return;
      }
      if (message.type === 'hello') {
        this.port?.close();
        this.clearRequest();
        this.snapshot = null;
        this.port = port;
        this.channel = message.channel;
        this.debug = 'debug' in message && message.debug === true;
        port.postMessage(JSON.stringify({ channel: this.channel, action: 'ready' }));
      } else if (this.port === port && this.channel === message.channel) {
        if (message.type === 'ack' && 'request' in message && message.request === this.pending?.request) {
          this.clearRequest();
        } else if (message.type === 'state') {
          this.snapshot = isSnapshot(message) ? message : null;
          if (!this.snapshot?.call.lastError) {
            this.dismissedCallError = null;
          }
        }
      }
    };
  }

  syncNotifications(state: NotificationStateEvent | null, viewedConversationId: string | null) {
    const settings = this.snapshot?.settings;
    if (!settings || !this.port) {
      return;
    }
    const sameProfile = settings.notifications && settings.user === userIdentity.connectionName && state?.user === settings.user;
    const data = sameProfile
      ? { user: state.user, version: state.version, ids: state.pending.map((item) => item.notificationId), viewedConversationId }
      : { user: settings.user, viewedConversationId: null };
    // One-way state, never displace an outstanding call or settings request.
    this.port.postMessage(JSON.stringify({ channel: this.channel, action: 'notifications', data }));
  }

  send(action: string, data: { id: string; muted?: boolean; route?: string }) {
    if (!this.connected || !this.port || this.settings?.user !== userIdentity.connectionName) {
      return false;
    }
    this.request(this.port, action, data);
    return true;
  }

  open(action: 'call.start', data: CallTarget): boolean;
  open(action: PhoneSettingsAction, data?: { enabled?: boolean }): boolean;
  open(action: PhoneSettingsAction | 'call.start', data: CallTarget | { enabled?: boolean } = {}) {
    if (!this.connected || !this.port || (action === 'call.start' && this.settings?.user !== userIdentity.connectionName)) {
      return false;
    }
    // The user gesture opens a foreground activity. The intent carries only a
    // one-use rendezvous ID; the command itself travels over the verified port.
    const request = this.request(this.port, action, data);
    const scheme = this.debug ? 'pimote-android-debug' : 'pimote-android';
    const pkg = this.debug ? 'com.pimote.android.debug' : 'com.pimote.android';
    location.assign(`intent://bridge/${request}#Intent;scheme=${scheme};package=${pkg};end`);
    return true;
  }
}

export const phone = new Phone();
if (typeof window !== 'undefined') {
  window.pimotePhone = (event) => phone.attach(event);
  if (window.pendingPhone) {
    phone.attach(window.pendingPhone);
    delete window.pendingPhone;
  }
}
