import type { Card } from '@pimote/shared';

/** Extension and widget cards belonging to the viewed root conversation. */
export class PanelStore {
  cards: Array<Card> = $state([]);

  get hasCards(): boolean {
    return this.cards.length > 0;
  }

  handlePanelUpdate(cards: Array<Card>): void {
    this.cards = cards;
  }

  reset(): void {
    this.cards = [];
  }
}

export const panelStore = new PanelStore();
