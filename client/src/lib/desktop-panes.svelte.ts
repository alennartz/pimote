import { panelStore } from './stores/panel-store.svelte.js';
import { sessionRegistry } from './stores/session-registry.svelte.js';

export const MIN_PANE_WIDTH = 288;
export const MIN_CHAT_WIDTH = 448;
const MAX_PANE_WIDTH = 640;

function width(preferred: number, available: number) {
  return Math.max(MIN_PANE_WIDTH, Math.min(preferred, MAX_PANE_WIDTH, available));
}

class DesktopPanes {
  leftCollapsed = $state(false);
  leftWidth = $state(320);
  rightWidth = $state(344);
  private emptyPanelSession = $state<string>();

  get rightOpen() {
    const id = sessionRegistry.viewedSessionId;
    if (!id || panelStore.isDrawer || !panelStore.open || panelStore.collapsed) {
      return false;
    }
    const root = sessionRegistry.subagentRoots[id];
    return Boolean(this.emptyPanelSession === id || panelStore.hasCards || root?.nodes.length || root?.boards.teams.length || sessionRegistry.getPendingSubagentResurrection(id));
  }

  private get fitsBoth() {
    return panelStore.containerWidth >= 2 * MIN_PANE_WIDTH + MIN_CHAT_WIDTH;
  }

  get leftOpen() {
    return !this.leftCollapsed && (this.fitsBoth || !this.rightOpen);
  }

  showLeft() {
    if (!this.fitsBoth && this.rightOpen) {
      this.toggleRight();
    }
    this.leftCollapsed = false;
  }

  toggleRight() {
    if (panelStore.isDrawer) {
      panelStore.togglePanel();
    } else if (this.rightOpen) {
      this.emptyPanelSession = undefined;
      panelStore.toggleCollapsed();
    } else {
      this.emptyPanelSession = sessionRegistry.viewedSessionId ?? undefined;
      panelStore.revealPanel();
    }
  }

  // Constrain the rendered widths without overwriting either desktop preference.
  get widths() {
    const space = Math.floor(panelStore.containerWidth) - MIN_CHAT_WIDTH;
    const left = this.leftOpen ? width(this.leftWidth, space - (this.rightOpen ? MIN_PANE_WIDTH : 0)) : 0;
    const right = this.rightOpen ? width(this.rightWidth, space - left) : 0;
    return { left, right, leftMax: width(MAX_PANE_WIDTH, space - right), rightMax: width(MAX_PANE_WIDTH, space - left) };
  }
}

export const desktopPanes = new DesktopPanes();
