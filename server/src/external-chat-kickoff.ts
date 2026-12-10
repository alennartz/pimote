import type { ChatKickoff } from '../../shared/dist/index.js';
import { contributionDeadline, contributionWords } from './shared-countdown.js';

interface KickoffPlan extends ChatKickoff {
  starter: { id: string };
}

interface KickoffOptions {
  ready: () => boolean;
  admit: (action: () => Promise<void>) => Promise<void>;
  launch: (starterId: string) => Promise<void>;
  changed: () => void;
}

export class ExternalChatKickoff {
  private plan?: KickoffPlan;
  private closed = false;
  private automaticAdmission = false;
  private manualAdmission = false;
  private launching = false;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: KickoffOptions) {}

  get starterId(): string | undefined {
    return this.plan?.starter.id;
  }

  snapshot(): ChatKickoff | undefined {
    const plan = this.plan;
    return plan && { held: plan.held, deadlineMs: plan.deadlineMs, startedAtMs: plan.startedAtMs, error: plan.error };
  }

  restore(starterId: string, startedAtMs: number): void {
    this.replacePlan({ starter: { id: starterId }, held: true, deadlineMs: Date.now(), startedAtMs });
  }

  start(starterId: string, text: string, startedAtMs: number): void {
    this.replacePlan({ starter: { id: starterId }, held: false, deadlineMs: contributionDeadline(startedAtMs, contributionWords(text)), startedAtMs });
  }

  contribute(text: string): void {
    const plan = this.plan;
    if (plan && !this.launching) {
      this.replacePlan({ ...plan, deadlineMs: contributionDeadline(Date.now(), contributionWords(text), plan.deadlineMs) });
    }
  }

  hold(held: boolean): void {
    const plan = this.requirePlan();
    if (this.launching) {
      throw new Error('The chat kickoff is already starting');
    }
    if (plan.held !== held) {
      this.replacePlan({ ...plan, held });
    }
  }

  async runNow(assertAttached: () => void): Promise<void> {
    const { starter } = this.requirePlan();
    if (this.manualAdmission || this.launching) {
      throw new Error('A chat kickoff request is already waiting');
    }
    this.manualAdmission = true;
    this.cancelTimer();
    try {
      await this.options.admit(async () => {
        const plan = this.requirePlan();
        if (plan.starter !== starter) {
          throw new Error('The chat kickoff changed before Run now was admitted');
        }
        assertAttached();
        if (!this.options.ready()) {
          throw new Error('Wait for the current run to finish');
        }
        await this.launch(plan);
      });
    } finally {
      this.manualAdmission = false;
      this.schedule();
    }
  }

  schedule(): void {
    this.cancelTimer();
    const plan = this.plan;
    if (!plan || this.automaticAdmission || !this.canStartAutomatically(plan)) {
      return;
    }
    this.timer = setTimeout(
      () => {
        this.timer = undefined;
        this.automaticAdmission = true;
        void this.admitAutomatic(plan);
      },
      Math.max(0, plan.deadlineMs - Date.now()),
    );
    this.timer.unref?.();
  }

  close(): void {
    this.closed = true;
    this.plan = undefined;
    this.cancelTimer();
  }

  private replacePlan(plan: KickoffPlan | undefined): void {
    if (!this.closed) {
      this.plan = plan;
      this.options.changed();
      this.schedule();
    }
  }

  private requirePlan(): KickoffPlan {
    if (!this.plan) {
      throw new Error('No chat kickoff is waiting');
    }
    return this.plan;
  }

  private cancelTimer(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private canStartAutomatically(plan: KickoffPlan): boolean {
    return !this.closed && !this.launching && !this.manualAdmission && !plan.held && !plan.error && this.options.ready();
  }

  private async admitAutomatic(plan: KickoffPlan): Promise<void> {
    try {
      await this.options.admit(async () => {
        if (this.plan === plan && this.canStartAutomatically(plan) && Date.now() >= plan.deadlineMs) {
          await this.launch(plan);
        }
      });
    } catch (error) {
      this.recordFailure(plan, error);
    } finally {
      this.automaticAdmission = false;
      this.schedule();
    }
  }

  private async launch(plan: KickoffPlan): Promise<void> {
    this.cancelTimer();
    this.launching = true;
    try {
      await this.options.launch(plan.starter.id);
      if (this.plan === plan) {
        this.replacePlan(undefined);
      }
    } catch (error) {
      this.recordFailure(plan, error);
      throw error;
    } finally {
      this.launching = false;
      this.schedule();
    }
  }

  private recordFailure(plan: KickoffPlan, error: unknown): void {
    if (this.plan === plan) {
      const message = error instanceof Error ? error.message : String(error);
      this.replacePlan({ ...plan, error: (message || 'Chat kickoff failed').slice(0, 1024) });
    }
  }
}
