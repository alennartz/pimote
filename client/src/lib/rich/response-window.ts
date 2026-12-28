import { resolve } from '$app/paths';
import { fileEditorStore } from '../stores/file-editor.svelte.js';
import { snapshotInteractions } from './interactive/mount.js';
import type { PassageSource, ReplyChip } from './interactive/replies.js';

export type ResponseBlock = { text: string; passageSource?: PassageSource; interactionKey?: string; savedInteractionKey?: string };
export type ResponseSnapshot = {
  blocks: Array<ResponseBlock>;
  cwd?: string | null;
  interactions: ReturnType<typeof snapshotInteractions>;
  canReply: boolean;
};

type Request = { type: 'read' } | { type: 'reply'; chip: ReplyChip } | { type: 'file'; path: string };
type Result = { type: 'document'; snapshot: ResponseSnapshot } | { type: 'notice' | 'error'; message: string };

export function openResponseWindow(blocks: Array<ResponseBlock>, cwd: string | null | undefined, stage?: (chip: ReplyChip, focus?: boolean) => boolean): boolean {
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(`pimote-response-${id}`);
  const reader = window.open(`${resolve('/response')}#${id}`, '_blank', 'popup,width=960,height=800');
  if (!reader) {
    channel.close();
    return false;
  }
  reader.opener = null;
  const keys = blocks.flatMap(({ interactionKey, savedInteractionKey }) => savedInteractionKey ?? interactionKey ?? []);
  const snapshot: ResponseSnapshot = { blocks, cwd, interactions: snapshotInteractions(keys), canReply: !!stage };
  channel.onmessage = ({ data }: MessageEvent<Request & { id: string }>) => {
    const send = (result: Result) => channel.postMessage({ ...result, id: data.id });
    switch (data.type) {
      case 'read':
        send({ type: 'document', snapshot });
        break;
      case 'reply':
        if (stage?.(data.chip, false)) {
          send({ type: 'notice', message: 'Added to reply' });
        } else {
          send({ type: 'error', message: 'Couldn’t add to reply. Check the conversation and draft in the original window.' });
        }
        break;
      case 'file':
        void fileEditorStore.openLinkedFile(data.path);
        send({ type: 'notice', message: 'Opening file in the original window' });
        break;
    }
  };
  // A transcript row may unmount while its reader is still open. Reloads keep the same window.
  const cleanup = setInterval(() => {
    if (!reader.closed) {
      return;
    }
    clearInterval(cleanup);
    channel.close();
  }, 3000);
  return true;
}

export function connectResponseWindow(id: string, display: (snapshot: ResponseSnapshot) => void, notify: (message: string) => void) {
  const channel = new BroadcastChannel(`pimote-response-${id}`);
  const pending = new Map<string, (result?: Result) => void>();
  channel.onmessage = ({ data }: MessageEvent<Result & { id: string }>) => pending.get(data.id)?.(data);

  function request(action: Request): Promise<true | string> {
    const id = crypto.randomUUID();
    const inlineErrors = action.type === 'reply' && action.chip.passage;
    return new Promise((resolve) => {
      const timer = setTimeout(() => finish({ type: 'error', message: 'The original window is unavailable.' }), 3000);
      function finish(result?: Result) {
        clearTimeout(timer);
        pending.delete(id);
        if (result?.type === 'document') {
          display(result.snapshot);
        } else if (result && (result.type === 'notice' || !inlineErrors)) {
          notify(result.message);
        }
        resolve(result?.type === 'error' ? result.message : true);
      }
      pending.set(id, finish);
      channel.postMessage({ ...action, id });
    });
  }

  void request({ type: 'read' });
  return {
    addToReply: (chip: ReplyChip) => request({ type: 'reply', chip }),
    openFile: (path: string) => request({ type: 'file', path }),
    close() {
      for (const finish of pending.values()) {
        finish();
      }
      channel.close();
    },
  };
}
