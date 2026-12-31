class RecapDialog {
  private requestedConversation = $state<string | null>(null);

  private eligibleConversation = $state<string | null>(null);

  setEligible(conversationId: string, eligible: boolean): void {
    if (eligible) {
      this.eligibleConversation = conversationId;
    } else if (this.eligibleConversation === conversationId) {
      this.eligibleConversation = null;
      this.requestedConversation = null;
    }
  }

  isEligible(conversationId: string | null): boolean {
    return conversationId !== null && this.eligibleConversation === conversationId;
  }

  request(conversationId: string): void {
    if (this.isEligible(conversationId)) {
      this.requestedConversation = conversationId;
    }
  }

  take(conversationId: string): boolean {
    if (this.requestedConversation !== conversationId) {
      return false;
    }
    this.requestedConversation = null;
    return true;
  }
}

export const recapDialog = new RecapDialog();
