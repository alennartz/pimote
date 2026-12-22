import { resolve } from '$app/paths';
import type { InlineVisual } from '@pimote/shared';
import { fileEditorStore } from '../stores/file-editor.svelte.js';
import { snapshotInteractions } from './interactive/mount.js';
import type { ReplyChip } from './interactive/replies.js';

export type ResponseBlock = { text: string; interactionKey?: string; savedInteractionKey?: string };
type Visual = { ref: string; visual: InlineVisual };
export type ResponseSnapshot = {
  blocks: Array<ResponseBlock>;
  cwd?: string | null;
  visuals: Array<Visual>;
  interactions: ReturnType<typeof snapshotInteractions>;
  canReply: boolean;
};

type Request = { type: 'read' } | { type: 'reply'; chip: ReplyChip } | { type: 'file'; path: string };
type Result = { type: 'document'; snapshot: ResponseSnapshot } | { type: 'notice'; message: string };

export function openResponseWindow(
  blocks: Array<ResponseBlock>,
  cwd: string | null | undefined,
  visuals: Array<Visual>,
  stage?: (chip: ReplyChip, focus?: boolean) => boolean,
): boolean {
  const id = crypto.randomUUID();
  const channel = new BroadcastChannel(`pimote-response-${id}`);
  const reader = window.open(`${resolve('/response')}#${id}`, '_blank', 'popup,width=960,height=800');
  if (!reader) {
    channel.close();
    return false;
  }
  reader.opener = null;
  const keys = blocks.flatMap(({ interactionKey, savedInteractionKey }) => savedInteractionKey ?? interactionKey ?? []);
  const snapshot: ResponseSnapshot = { blocks, cwd, visuals, interactions: snapshotInteractions(keys), canReply: !!stage };
  const send = (result: Result) => channel.postMessage(result);
  channel.onmessage = ({ data }: MessageEvent<Request>) => {
    switch (data.type) {
      case 'read':
        send({ type: 'document', snapshot });
        break;
      case 'reply':
        send({ type: 'notice', message: stage?.(data.chip, false) ? 'Added to reply' : 'Couldn’t add to reply. Check the conversation and draft in the original window.' });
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
  let timeout: ReturnType<typeof setTimeout>;
  function request(action: Request) {
    clearTimeout(timeout);
    timeout = setTimeout(() => notify('The original window is unavailable.'), 3000);
    channel.postMessage(action);
  }
  channel.onmessage = ({ data }: MessageEvent<Result>) => {
    clearTimeout(timeout);
    if (data.type === 'document') {
      display(data.snapshot);
    } else {
      notify(data.message);
    }
  };
  request({ type: 'read' });
  return {
    addToReply: (chip: ReplyChip) => request({ type: 'reply', chip }),
    openFile: (path: string) => request({ type: 'file', path }),
    close() {
      clearTimeout(timeout);
      channel.close();
    },
  };
}
