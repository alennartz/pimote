import type { QuestionOutcome } from '@pimote/sdk';
import type { ChatKickoff, ExtensionUiResponseCommand, QuestionState } from '../../shared/dist/index.js';
import { contributionDeadline, contributionWords } from './shared-countdown.js';

const MIN_VOTING_WINDOW_MS = 15_000;

interface Ballot {
  choice: string;
  optionIndex?: number;
  annotation?: string;
}

function readBallot({ vote, value }: ExtensionUiResponseCommand, options: ReadonlyArray<string>): Ballot {
  if (typeof vote === 'object' && vote !== null) {
    if ('optionIndex' in vote && Number.isInteger(vote.optionIndex)) {
      const choice = options[vote.optionIndex];
      if (choice !== undefined && (vote.annotation === undefined || typeof vote.annotation === 'string')) {
        return { choice, optionIndex: vote.optionIndex, annotation: vote.annotation };
      }
    } else if ('customAnswer' in vote && typeof vote.customAnswer === 'string' && vote.customAnswer.trim()) {
      return { choice: vote.customAnswer };
    }
  } else if (vote === undefined && typeof value === 'string' && value.trim()) {
    // Older clients send one string for the choice and its optional note.
    const exact = options.indexOf(value);
    if (exact !== -1) {
      return { choice: value, optionIndex: exact };
    }
    const optionIndex = options.findIndex((option) => value.startsWith(`${option}\nAnnotation: `));
    const choice = options[optionIndex];
    if (choice !== undefined) {
      return { choice, optionIndex, annotation: value.slice(choice.length + '\nAnnotation: '.length) };
    }
    return { choice: value };
  }
  throw new Error('Invalid question vote');
}

function groupVotes(ballots: ReadonlyMap<string, Ballot>) {
  const choices = new Map<string | number, { choice: string; optionIndex?: number; votes: Array<{ username: string; annotation?: string }> }>();
  for (const [username, { choice, optionIndex, annotation }] of ballots) {
    const key = optionIndex ?? choice;
    const group = choices.get(key) ?? { choice, optionIndex, votes: [] };
    group.votes.push({ username, annotation });
    choices.set(key, group);
  }
  return [...choices.values()].map((choice) => ({ ...choice, count: choice.votes.length })).sort((a, b) => b.count - a.count);
}

export class SharedQuestion {
  private readonly votes = new Map<string, Ballot>();
  private countdown?: ChatKickoff;
  private timer?: ReturnType<typeof setTimeout>;

  constructor(
    private readonly options: ReadonlyArray<string>,
    private readonly connectedUsers: () => ReadonlyArray<string>,
    private readonly publish: (question: SharedQuestion) => void,
    private readonly finish: (value: string | undefined, users: ReadonlyArray<string>, outcome?: QuestionOutcome) => void,
  ) {}

  snapshot(username?: string): QuestionState {
    const ballot = username === undefined ? undefined : this.votes.get(username);
    const ownVote = ballot && (ballot.optionIndex === undefined ? { customAnswer: ballot.choice } : { optionIndex: ballot.optionIndex, annotation: ballot.annotation });
    return { voteCount: this.votes.size, countdown: this.countdown, ownVote };
  }

  respond(command: ExtensionUiResponseCommand, username: string): 'answered' | undefined {
    const now = Date.now();
    const countdown = this.countdown;
    if (countdown && !countdown.held && now >= countdown.deadlineMs) {
      this.finishVoting();
      return;
    }
    if (command.questionControl !== undefined) {
      if (!countdown) {
        throw new Error('No question countdown is active');
      }
      switch (command.questionControl) {
        case 'finish':
          this.finishVoting();
          return;
        case 'hold':
        case 'resume':
          this.updateCountdown({ ...countdown, held: command.questionControl === 'hold' });
          return;
        default:
          throw new Error('Invalid question control');
      }
    }
    const shared = countdown !== undefined || new Set([...this.connectedUsers(), username]).size > 1;
    if (command.cancelled) {
      if (!shared) {
        this.finish(undefined, []);
      }
      return;
    }
    const ballot = readBallot(command, this.options);
    if (!shared) {
      const { choice, optionIndex, annotation } = ballot;
      this.finish(annotation === undefined ? choice : `${choice}\nAnnotation: ${annotation}`, [username], {
        kind: 'solo',
        answer: choice,
        ...(optionIndex !== undefined && { optionIndex }),
        ...(annotation !== undefined && { note: annotation }),
      });
      return 'answered';
    }
    const previous = this.votes.get(username);
    if (previous?.choice === ballot.choice && previous.optionIndex === ballot.optionIndex && previous.annotation === ballot.annotation) {
      return;
    }
    this.votes.set(username, ballot);
    const words = ballot.optionIndex === undefined ? contributionWords(ballot.choice) : 1 + contributionWords(ballot.annotation ?? '');
    const deadlineMs = contributionDeadline(now, words, countdown?.deadlineMs);
    this.updateCountdown({
      held: countdown?.held ?? false,
      startedAtMs: countdown?.startedAtMs ?? now,
      deadlineMs: countdown ? deadlineMs : Math.max(now + MIN_VOTING_WINDOW_MS, deadlineMs),
    });
    return 'answered';
  }

  close(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }

  private updateCountdown(countdown: ChatKickoff): void {
    this.close();
    this.countdown = countdown;
    this.publish(this);
    if (countdown.held) {
      return;
    }
    const remaining = countdown.deadlineMs - Date.now();
    if (remaining <= 0) {
      this.finishVoting();
      return;
    }
    this.timer = setTimeout(() => this.finishVoting(), remaining);
    this.timer.unref?.();
  }

  private finishVoting(): void {
    const result = groupVotes(this.votes);
    this.finish(JSON.stringify({ result }), [...this.votes.keys()], {
      kind: 'shared',
      choices: result.map(({ choice, optionIndex, votes }) => ({
        answer: choice,
        ...(optionIndex !== undefined && { optionIndex }),
        votes: votes.map(({ username, annotation }) => ({ username, ...(annotation !== undefined && { note: annotation }) })),
      })),
    });
  }
}
