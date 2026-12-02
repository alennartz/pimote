// LoginStore — client-side interactive provider-login state machine.
//
// See docs/plans/provider-login.md → "Client LoginStore". Backs the global
// LoginDialog. Owns the reactive flow state, the provider list, and the current
// LoginStep. Uses constructor-injected seams so tests can substitute an
// in-memory command bus without a real WebSocket.
//
// Flow:
//   open()          → login_list, state 'listing' → 'picking'
//   begin(id)       → login_begin, state 'running'
//   submitInput(v)  → login_input (resolves a prompt/select step)
//   cancel()        → login_cancel
// Incoming `login_step` events are routed via handleStep(); the terminal
// `done` step moves to state 'done', and on success the store re-pulls
// get_available_models for the viewed session so the model picker refreshes.

import type { LoginStep, LoginProviderInfo, LoginListResponseData, LoginBeginResponseData, LogoutResponseData, PimoteCommand, PimoteResponse } from '@pimote/shared';

export type LoginFlowState = 'idle' | 'listing' | 'picking' | 'running' | 'done';

export interface LoginStoreState {
  flow: LoginFlowState;
  providers: Array<LoginProviderInfo>;
  /** The most recent step received from the server while running. */
  currentStep: LoginStep | null;
  /**
   * Persistent auth-URL info for the authorization-code (Claude/ChatGPT) flow.
   * pi calls onAuth and then immediately onManualCodeInput, so the `auth` step is
   * followed at once by a `prompt` step that overwrites currentStep. We latch the
   * auth URL here so the "Open auth page" link stays reachable while the paste
   * prompt is shown. Null for device-code (Copilot) flows. Cleared on each
   * begin()/close().
   */
  authInfo: { url: string; instructions?: string } | null;
  /** Informational provider-auth notices accumulated for the current flow. */
  infoSteps: Array<Extract<LoginStep, { kind: 'info' }>>;
  /** Set when the flow ended; mirrors the terminal `done` step's success flag. */
  succeeded: boolean | null;
  /** Error string from a failed terminal step, if any. */
  error: string | null;
}

export interface LoginStoreSeams {
  /** Sends a command over the pimote WS. Returns the server response. */
  sendCommand: (cmd: PimoteCommand) => Promise<PimoteResponse>;
  /** The session currently viewed by the operator — target for the model re-pull. */
  getViewedSessionId: () => string | null;
}

function isObject(value: unknown): value is object {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isProviderInfo(value: unknown): value is LoginProviderInfo {
  return (
    isObject(value) &&
    'id' in value &&
    typeof value.id === 'string' &&
    'name' in value &&
    typeof value.name === 'string' &&
    'loggedIn' in value &&
    typeof value.loggedIn === 'boolean'
  );
}

function isProviderList(data: unknown): data is LoginListResponseData {
  return isObject(data) && 'providers' in data && Array.isArray(data.providers) && data.providers.every(isProviderInfo);
}

function isOkData(data: unknown): data is { ok: boolean } {
  return isObject(data) && 'ok' in data && typeof data.ok === 'boolean';
}

export class LoginStore {
  state: LoginStoreState = $state({
    flow: 'idle',
    providers: [],
    currentStep: null,
    authInfo: null,
    infoSteps: [],
    succeeded: null,
    error: null,
  });

  private readonly seams: LoginStoreSeams;
  private generation = 0;
  private loginGeneration: number | null = null;

  constructor(seams: LoginStoreSeams) {
    this.seams = seams;
  }

  /** Open the dialog: fetch the provider list and move to the picker. */
  async open(): Promise<void> {
    const generation = ++this.generation;
    this.state.flow = 'listing';
    const resp = await this.seams.sendCommand({
      type: 'login_list',
      id: crypto.randomUUID(),
    });
    if (generation !== this.generation) {
      return;
    }
    this.state.providers = isProviderList(resp.data) ? resp.data.providers : [];
    this.state.flow = 'picking';
  }

  /** Begin a login flow. Returns false if busy, or null if the dialog was superseded. */
  async begin(providerId: string): Promise<boolean | null> {
    // Clear any prior flow's step state BEFORE sending the command. Some
    // providers (e.g. GitHub Copilot) emit their first step synchronously
    // inside the server's login_begin handling — that login_step event can
    // reach us and be routed through handleStep before this command's response
    // resolves. Resetting here (rather than after the await) ensures we don't
    // clobber an already-arrived step, which previously left such flows stuck
    // on a blank "Working…" screen.
    this.state.currentStep = null;
    this.state.authInfo = null;
    this.state.infoSteps = [];
    this.state.succeeded = null;
    this.state.error = null;
    const generation = this.generation;
    this.loginGeneration = generation;
    const resp = await this.seams.sendCommand({
      type: 'login_begin',
      id: crypto.randomUUID(),
      providerId,
    });
    if (generation !== this.generation) {
      return null;
    }
    if (!isOkData(resp.data) || !resp.data.ok) {
      return false;
    }
    this.state.flow = 'running';
    return true;
  }

  /**
   * Log out from `providerId`. On success, re-pull the provider list (to refresh
   * the logged-in badges) and the viewed session's available models (so the
   * provider's models drop out of the picker). Returns whether logout succeeded.
   */
  async logout(providerId: string): Promise<boolean> {
    const resp = await this.seams.sendCommand({
      type: 'logout',
      id: crypto.randomUUID(),
      providerId,
    });
    if (!isOkData(resp.data) || !resp.data.ok) {
      return false;
    }
    const list = await this.seams.sendCommand({
      type: 'login_list',
      id: crypto.randomUUID(),
    });
    this.state.providers = isProviderList(list.data) ? list.data.providers : this.state.providers;
    const sessionId = this.seams.getViewedSessionId();
    if (sessionId) {
      void this.seams.sendCommand({
        type: 'get_available_models',
        id: crypto.randomUUID(),
        sessionId,
      });
    }
    return true;
  }

  /** Submit a value for the current prompt/select step (keyed by its requestId). */
  async submitInput(value: string): Promise<void> {
    const step = this.state.currentStep;
    if (!step || (step.kind !== 'prompt' && step.kind !== 'select')) {
      return;
    }
    await this.seams.sendCommand({
      type: 'login_input',
      id: crypto.randomUUID(),
      requestId: step.requestId,
      value,
    });
  }

  /** Cancel the in-flight flow and reset to idle. */
  async cancel(): Promise<void> {
    this.generation++;
    this.state.flow = 'idle';
    await this.seams.sendCommand({ type: 'login_cancel', id: crypto.randomUUID() });
  }

  /** Route an incoming `login_step` event into the state machine. */
  handleStep(step: LoginStep): void {
    if (this.loginGeneration !== this.generation) {
      return;
    }
    if (step.kind === 'done') {
      this.state.flow = 'done';
      this.state.succeeded = step.success;
      this.state.error = step.error ?? null;
      if (step.success) {
        const sessionId = this.seams.getViewedSessionId();
        if (sessionId) {
          void this.seams.sendCommand({
            type: 'get_available_models',
            id: crypto.randomUUID(),
            sessionId,
          });
        }
      }
      return;
    }
    // Notices are flow-scoped: retain them while later interactive steps replace
    // the active control.
    if (step.kind === 'info') {
      this.state.infoSteps.push(step);
      return;
    }
    // Latch the auth URL so it survives the manual-code `prompt` step that pi
    // emits immediately after `auth` (which would otherwise overwrite it).
    if (step.kind === 'auth') {
      this.state.authInfo = { url: step.url, instructions: step.instructions };
    }
    this.state.currentStep = step;
  }

  /** Reset the store to its initial idle state. */
  close(): void {
    this.generation++;
    this.state.flow = 'idle';
    this.state.providers = [];
    this.state.currentStep = null;
    this.state.authInfo = null;
    this.state.infoSteps = [];
    this.state.succeeded = null;
    this.state.error = null;
  }
}

// Type-only references so unused-import checks stay quiet until implementation.
export type { LoginListResponseData, LoginBeginResponseData, LogoutResponseData };
