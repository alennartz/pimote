import type { ExtensionUiResponseCommand, QuestionState } from '@pimote/shared';
import { connection } from '#lib/stores/connection.svelte.js';
import { sessionRegistry } from '#lib/stores/session-registry.svelte.js';
import { SvelteMap, SvelteSet } from 'svelte/reactivity';

/**
 * Shared reactive queue for extension UI requests.
 * Both the inline select panel and the modal dialog consume from this.
 */

export interface DialogRequest {
  requestId: string;
  sessionId: string;
  method: string;
  title?: string;
  message?: string;
  options?: Array<string | { label: string; value: string }>;
  allowCustomAnswer?: boolean;
  placeholder?: string;
  prefill?: string;
  content?: string;
  question?: QuestionState;
}

type ResponseData = Pick<ExtensionUiResponseCommand, 'value' | 'confirmed' | 'cancelled' | 'vote' | 'questionControl'>;

const FIRE_AND_FORGET = new Set(['setStatus', 'setWidget', 'notify', 'setEditorText', 'setTitle']);

/** Methods rendered inline (not as a modal) */
export const INLINE_METHODS = new SvelteSet(['select', 'confirm']);

let queue = $state<Array<DialogRequest>>([]);
export type AnswerEdit = { kind: 'other' } | { kind: 'note'; label: string; value: string; optionIndex: number };
export type AnswerDraft = AnswerEdit & { text: string };
const editorDrafts = $state<Record<string, string | AnswerDraft>>({});
// eslint-disable-next-line svelte/prefer-svelte-reactivity -- request deduplication, not rendered state
const dismissedQuestions = new Map<string, { request: DialogRequest }>();
let _initialized = false;

/** Draft keys include the session because request IDs are only session-scoped. */
function requestKey(sessionId: string, requestId: string): string {
  return `${sessionId}\u0000${requestId}`;
}

function hasEditorDraft(key: string): boolean {
  return Object.hasOwn(editorDrafts, key);
}

const pendingResponses = new SvelteMap<string, ResponseAttempt>();

interface ResponseAttempt {
  key: string;
  sessionId: string;
  requestId: string;
}

function invalidateSessionResponses(sessionId: string): void {
  for (const [key, attempt] of pendingResponses) {
    if (attempt.sessionId === sessionId) {
      pendingResponses.delete(key);
    }
  }
}

function invalidateResponse(key: string): void {
  pendingResponses.delete(key);
}

function responseIsCurrent(attempt: ResponseAttempt): boolean {
  return pendingResponses.get(attempt.key) === attempt;
}

function removeEditorDraft(sessionId: string, requestId: string): void {
  const key = requestKey(sessionId, requestId);
  if (hasEditorDraft(key)) {
    delete editorDrafts[key];
  }
}

function removeSessionEditorDrafts(sessionId: string, replayed: Set<string>): void {
  const prefix = `${sessionId}\u0000`;
  for (const key of Object.keys(editorDrafts)) {
    if (key.startsWith(prefix) && !replayed.has(key)) {
      delete editorDrafts[key];
    }
  }
}

interface RestoreState {
  /** Requests delivered after the most recent restore started event. */
  replayed: Set<string>;
}

const restores = new SvelteMap<string, RestoreState>();

function removeSessionDismissals(sessionId: string, replayed?: Set<string>): void {
  const prefix = `${sessionId}\u0000`;
  for (const key of dismissedQuestions.keys()) {
    if (key.startsWith(prefix) && !replayed?.has(key)) {
      dismissedQuestions.delete(key);
    }
  }
}

function discardSession(sessionId: string): void {
  queue = queue.filter((r) => r.sessionId !== sessionId);
  removeSessionEditorDrafts(sessionId, new Set());
  removeSessionDismissals(sessionId);
  restores.delete(sessionId);
  invalidateSessionResponses(sessionId);
}

async function sendQuestionResponse(entry: DialogRequest, data: ResponseData): Promise<boolean> {
  const { sessionId, requestId } = entry;
  const key = requestKey(sessionId, requestId);
  const dismissal = data.cancelled ? { request: entry } : undefined;
  if (dismissal) {
    dismissedQuestions.set(key, dismissal);
    queue = queue.filter((request) => request !== entry);
  }

  let accepted = false;
  try {
    const response = await connection.send({ type: 'extension_ui_response', sessionId, requestId, ...data });
    accepted = response.success;
  } catch (error) {
    console.warn('[extension-ui] failed to send question response', error);
  }
  if (!accepted && dismissal && dismissedQuestions.get(key) === dismissal) {
    dismissedQuestions.delete(key);
    const restore = restores.get(sessionId);
    if (!restore || restore.replayed.has(key)) {
      queue = [...queue, dismissal.request];
    }
  }
  return accepted;
}

function ensureListener() {
  if (_initialized) {
    return;
  }
  _initialized = true;

  connection.onEvent((event) => {
    if (event.type === 'session_closed' || event.type === 'session_replaced') {
      discardSession(event.type === 'session_closed' ? event.sessionId : event.oldSessionId);
      return;
    }
    if (event.type === 'extension_ui_resolved') {
      queue = queue.filter((r) => !(r.sessionId === event.sessionId && r.requestId === event.requestId));
      removeEditorDraft(event.sessionId, event.requestId);
      const key = requestKey(event.sessionId, event.requestId);
      dismissedQuestions.delete(key);
      invalidateResponse(key);
      return;
    }
    // A restore re-sends every dialog still pending on the server. Drop the
    // local copies first: another observer may have answered one while this
    // client was offline, and extension_ui_resolved is not replayed. Drafts
    // stay in the separate buffer until the restore completes.
    if (event.type === 'session_restore') {
      if (event.status === 'started') {
        queue = queue.filter((r) => r.sessionId !== event.sessionId);
        invalidateSessionResponses(event.sessionId);
        // A second start replaces the replay set, but never drops drafts. This
        // keeps an interrupted restore safe until its eventual completion.
        restores.set(event.sessionId, { replayed: new Set() });
        return;
      }
      const restore = restores.get(event.sessionId);
      if (restore) {
        removeSessionEditorDrafts(event.sessionId, restore.replayed);
        // A response attempt for a request that was replayed remains valid. An
        // attempt for a stale request must not re-add it after completion.
        for (const [key, attempt] of pendingResponses) {
          if (attempt.sessionId === event.sessionId && !restore.replayed.has(key)) {
            pendingResponses.delete(key);
          }
        }
      }
      return;
    }
    if (event.type !== 'extension_ui_request') {
      return;
    }
    const req = event;
    if (FIRE_AND_FORGET.has(req.method)) {
      return;
    }
    const key = requestKey(req.sessionId, req.requestId);
    const restore = restores.get(req.sessionId);
    if (restore) {
      restore.replayed.add(key);
    }
    const dismissal = dismissedQuestions.get(key);
    if (req.question && dismissal) {
      dismissal.request = req;
      return;
    }
    const existing = queue.find((r) => r.sessionId === req.sessionId && r.requestId === req.requestId);
    if (!existing) {
      queue = [...queue, req];
    } else if (req.question) {
      queue = queue.map((r) => (r === existing ? req : r));
    }
  });

  // The server replays pending UI after the wire restore completion event.
  connection.onSessionRestoreComplete?.((sessionId) => {
    const restore = restores.get(sessionId);
    if (!restore) {
      return;
    }
    removeSessionDismissals(sessionId, restore.replayed);
    restores.delete(sessionId);
  });
  connection.onSessionUnavailable?.(discardSession);
}

export function getExtensionUiQueue() {
  ensureListener();
  return {
    get all() {
      return queue;
    },
    get inlineCurrent(): DialogRequest | null {
      const surfaceId = sessionRegistry.viewedSurfaceSessionId;
      return queue.find((r) => INLINE_METHODS.has(r.method) && r.sessionId === surfaceId) ?? null;
    },
    get modalCurrent(): DialogRequest | null {
      const surfaceId = sessionRegistry.viewedSurfaceSessionId;
      return queue.find((r) => !INLINE_METHODS.has(r.method) && r.sessionId === surfaceId) ?? null;
    },
    hasRequestForSession(sessionId: string): boolean {
      return queue.some((r) => r.sessionId === sessionId);
    },
    getAnswerDraft(request: DialogRequest): AnswerDraft | null {
      const draft = editorDrafts[requestKey(request.sessionId, request.requestId)];
      return typeof draft === 'object' ? draft : null;
    },
    setAnswerDraft(request: DialogRequest, draft: AnswerDraft | null): void {
      const key = requestKey(request.sessionId, request.requestId);
      if (draft) {
        editorDrafts[key] = draft;
      } else {
        delete editorDrafts[key];
      }
    },
    /** Return an editor draft, or its original prefill when no draft exists. */
    getEditorValue(request: DialogRequest): string {
      const draft = editorDrafts[requestKey(request.sessionId, request.requestId)];
      return typeof draft === 'string' ? draft : (request.prefill ?? '');
    },
    /** Store only an editor value that differs from the original prefill. */
    setEditorValue(request: DialogRequest, value: string): void {
      if (request.method !== 'editor') {
        return;
      }
      const key = requestKey(request.sessionId, request.requestId);
      if (value === (request.prefill ?? '')) {
        if (hasEditorDraft(key)) {
          delete editorDrafts[key];
        }
      } else {
        // Keep the own property even for an empty string. Empty text is a real
        // draft when the original prefill was non-empty.
        editorDrafts[key] = value;
      }
    },
    sendResponse(requestId: string, sessionId: string, data: ResponseData): Promise<boolean> {
      const key = requestKey(sessionId, requestId);
      const entry = queue.find((r) => r.requestId === requestId && r.sessionId === sessionId);
      if (entry?.question) {
        return sendQuestionResponse(entry, data);
      }
      if (data.vote || data.questionControl) {
        return Promise.resolve(false);
      }
      // Optimistically remove so the dialog closes immediately…
      queue = queue.filter((r) => !(r.requestId === requestId && r.sessionId === sessionId));
      const attempt: ResponseAttempt = { key, sessionId, requestId };
      pendingResponses.set(key, attempt);
      return connection
        .send({
          type: 'extension_ui_response',
          sessionId,
          requestId,
          ...data,
        })
        .then(
          () => {
            // Only the live attempt may settle its editor draft. A stale
            // response can arrive after a restore replay and newer edits.
            if (!responseIsCurrent(attempt)) {
              return true;
            }
            pendingResponses.delete(key);
            removeEditorDraft(sessionId, requestId);
            return true;
          },
          (error: unknown) => {
            // …but if the send fails (e.g. WS down), re-queue the entry so the
            // user keeps an affordance to answer once reconnected, and don't
            // leak an unhandled rejection. An intervening resolution, session
            // close, or restore lifecycle event invalidates this attempt.
            console.warn('[extension-ui] failed to send response; re-queuing', error);
            if (!responseIsCurrent(attempt)) {
              return false;
            }
            pendingResponses.delete(key);
            if (entry && !queue.some((r) => r.sessionId === sessionId && r.requestId === requestId)) {
              queue = [...queue, entry];
            }
            return false;
          },
        );
    },
  };
}
