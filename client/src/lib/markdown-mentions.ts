import { mount, unmount } from 'svelte';
import type { ConversationMember } from '@pimote/shared';
import { participantScope } from './stores/conversation-directory.svelte.js';
import InlineMentions from './components/InlineMentions.svelte';

function isText(node: Node): node is Text {
  return node.nodeType === Node.TEXT_NODE;
}

export function markdownMentions(container: HTMLElement, members: () => Array<ConversationMember>, scope: () => string) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const nodes: Array<Text> = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (isText(node) && node.data.includes('@') && !node.parentElement?.closest('code, pre, a, button, blockquote, .rich-block')) {
      nodes.push(node);
    }
  }

  const mounted: Array<ReturnType<typeof mount>> = [];
  for (const node of nodes) {
    if (!node.parentNode) {
      continue;
    }
    // A handle may span several streaming chunks. Merge just this run, not live rich blocks.
    const text = node.wholeText;
    while (node.previousSibling?.nodeType === Node.TEXT_NODE) {
      node.previousSibling.remove();
    }
    while (node.nextSibling?.nodeType === Node.TEXT_NODE) {
      node.nextSibling.remove();
    }
    const target = document.createElement('span');
    node.replaceWith(target);
    mounted.push(
      mount(InlineMentions, {
        target,
        context: new Map([[participantScope, scope]]),
        props: {
          text,
          get members() {
            return members();
          },
        },
      }),
    );
  }
  return () => {
    for (const component of mounted) {
      void unmount(component);
    }
  };
}
