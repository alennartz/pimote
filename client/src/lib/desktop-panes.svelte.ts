import { getNavigationExpanded, setNavigationExpanded } from './stores/persistence.js';
import { conversationRegistry } from './stores/conversation-registry.svelte.js';

export const MIN_PANE_WIDTH = 288;
export const MIN_CHAT_WIDTH = 448;
const MAX_PANE_WIDTH = 640;
const RAIL_WIDTH = 48;

function width(preferred: number, available: number) {
  return Math.max(MIN_PANE_WIDTH, Math.min(preferred, MAX_PANE_WIDTH, available));
}

class DesktopPanes {
  leftExpanded = $state(getNavigationExpanded());
  leftWidth = $state(320);
  rightWidth = $state(344);
  containerWidth = $state(Number.POSITIVE_INFINITY);
  private openRoot = $state<string | null>(null);
  expanded = $state(false);
  agents = $state(false);

  get rightOpen() {
    return this.openRoot !== null && this.openRoot === conversationRegistry.viewedConversationId;
  }

  reconcile(visible: boolean) {
    if (!this.openRoot) {
      return;
    }
    const root = conversationRegistry.subagentRoots[this.openRoot];
    // Until the provider has restored its hierarchy, an empty snapshot is not final.
    if (!visible || !this.rightOpen || (root?.ready && !root.nodes.length)) {
      this.closeRight();
    }
  }

  closeRight() {
    this.openRoot = null;
    this.expanded = false;
    this.agents = false;
  }

  toggleRight() {
    const id = conversationRegistry.viewedConversationId;
    if (this.rightOpen || !id || !conversationRegistry.subagentRoots[id]?.nodes.length) {
      this.closeRight();
    } else {
      this.openRoot = id;
    }
  }

  private get fitsBoth() {
    return this.containerWidth >= 2 * MIN_PANE_WIDTH + MIN_CHAT_WIDTH;
  }

  get leftOpen() {
    return this.leftExpanded && (this.fitsBoth || !this.rightOpen);
  }

  toggleLeft() {
    if (this.leftOpen) {
      this.leftExpanded = false;
    } else {
      this.showLeft();
    }
    setNavigationExpanded(this.leftExpanded);
  }

  showLeft() {
    if (!this.fitsBoth) {
      this.closeRight();
    }
    this.leftExpanded = true;
  }

  // Constrain the rendered widths without overwriting either desktop preference.
  get widths() {
    const space = Math.floor(this.containerWidth) - MIN_CHAT_WIDTH;
    const left = this.leftOpen ? width(this.leftWidth, space - (this.rightOpen ? MIN_PANE_WIDTH : 0)) : RAIL_WIDTH;
    const right = this.rightOpen ? width(this.rightWidth, space - left) : 0;
    return { left, right, leftMax: width(MAX_PANE_WIDTH, space - right), rightMax: width(MAX_PANE_WIDTH, space - left) };
  }
}

export const desktopPanes = new DesktopPanes();
