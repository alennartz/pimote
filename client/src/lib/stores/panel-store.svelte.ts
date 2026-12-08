import type { Card } from '@pimote/shared';
import type { MobileSessionNavigation } from '#lib/mobile-session-navigation.js';
import { panelPresentationForWidth } from '#lib/subagent-view-state.js';

type DrawerNavigation = Pick<MobileSessionNavigation, 'screen' | 'open' | 'close'>;

/**
 * Reactive panel store for card data received from the server.
 * Receives panel_update events and exposes the current card list.
 */
export class PanelStore {
  cards: Array<Card> = $state([]);

  /** Desktop sidepane visibility. Cards stay in the store while collapsed. */
  collapsed: boolean = $state(false);
  /** The panel host switches to a drawer when its conversation container is narrow. */
  presentation: 'sidebar' | 'drawer' = $state('sidebar');
  private localOpen = $state(true);
  private drawerNavigation: DrawerNavigation | undefined;
  containerWidth: number = $state(Number.POSITIVE_INFINITY);

  setDrawerNavigation(navigation: DrawerNavigation): void {
    this.drawerNavigation = navigation;
  }

  get open(): boolean {
    return this.isDrawer && this.drawerNavigation ? this.drawerNavigation.screen !== null : this.localOpen;
  }

  get isDrawer(): boolean {
    return this.presentation === 'drawer';
  }

  /** Measure the host container, not the viewport. */
  setContainerWidth(width: number): void {
    if (!Number.isFinite(width)) {
      return;
    }
    this.containerWidth = width;
    const presentation = panelPresentationForWidth(width);
    if (presentation === this.presentation) {
      return;
    }
    this.presentation = presentation;
    this.localOpen = presentation === 'sidebar' && !this.collapsed;
  }

  openPanel(): void {
    if (this.isDrawer && this.drawerNavigation) {
      this.drawerNavigation.open();
    } else {
      this.localOpen = true;
    }
  }

  /** Reveal the host for actions that originate outside the panel. */
  revealPanel(): void {
    this.collapsed = false;
    this.openPanel();
  }

  closePanel(): void {
    if (this.isDrawer && this.drawerNavigation) {
      this.drawerNavigation.close();
    } else {
      this.localOpen = false;
    }
  }

  togglePanel(): void {
    if (this.open) {
      this.closePanel();
    } else {
      this.openPanel();
    }
  }

  get hasCards(): boolean {
    return this.cards.length > 0;
  }

  /** Replace the card list with new data from a panel_update event. Opens a collapsed pane when cards arrive for an empty list. */
  handlePanelUpdate(cards: Array<Card>): void {
    const hadCards = this.cards.length > 0;
    this.cards = cards;
    if (!hadCards && cards.length > 0) {
      this.collapsed = false;
    }
  }

  toggleCollapsed(): void {
    this.collapsed = !this.collapsed;
    if (this.presentation === 'sidebar') {
      this.localOpen = !this.collapsed;
    }
  }

  /** Clear all cards (e.g., when active session changes). */
  reset(): void {
    this.cards = [];
  }
}

export const panelStore = new PanelStore();
