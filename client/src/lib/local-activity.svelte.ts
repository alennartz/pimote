const ACTIVE_FOR_MS = 5 * 60_000;
// Even script-driven scrolling emits trusted scroll events. Count the initiating input instead.
const INPUT_EVENTS = ['keydown', 'pointerdown', 'touchstart', 'wheel'] as const;

export function isActiveSince(time: number | null): boolean {
  if (time === null || typeof document === 'undefined' || document.visibilityState !== 'visible' || !document.hasFocus()) {
    return false;
  }
  const age = Date.now() - time;
  return age >= 0 && age < ACTIVE_FOR_MS;
}

class LocalActivity {
  #lastInput = $state(0);
  #lastInputAt: number | null = null;

  get lastInput(): number {
    return this.#lastInput;
  }

  isActive(): boolean {
    return isActiveSince(this.#lastInputAt);
  }

  start(): () => void {
    const record = (event: Event) => {
      if (!event.isTrusted) {
        return;
      }
      this.#lastInputAt = Date.now();
      this.#lastInput++;
    };
    for (const type of INPUT_EVENTS) {
      window.addEventListener(type, record, { capture: true, passive: true });
    }
    return () => {
      for (const type of INPUT_EVENTS) {
        window.removeEventListener(type, record, true);
      }
      this.#lastInputAt = null;
    };
  }
}

export const localActivity = new LocalActivity();
