class RecapDialog {
  private requestedSession = $state<string | null>(null);

  private eligibleSession = $state<string | null>(null);

  setEligible(sessionId: string, eligible: boolean): void {
    if (eligible) {
      this.eligibleSession = sessionId;
    } else if (this.eligibleSession === sessionId) {
      this.eligibleSession = null;
      this.requestedSession = null;
    }
  }

  isEligible(sessionId: string | null): boolean {
    return sessionId !== null && this.eligibleSession === sessionId;
  }

  request(sessionId: string): void {
    if (this.isEligible(sessionId)) {
      this.requestedSession = sessionId;
    }
  }

  take(sessionId: string): boolean {
    if (this.requestedSession !== sessionId) {
      return false;
    }
    this.requestedSession = null;
    return true;
  }
}

export const recapDialog = new RecapDialog();
