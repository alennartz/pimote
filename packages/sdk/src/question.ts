export type QuestionOutcome =
  | {
      kind: 'shared';
      choices: ReadonlyArray<{
        answer: string;
        optionIndex?: number;
        votes: ReadonlyArray<{ username: string; note?: string }>;
      }>;
    }
  | { kind: 'solo'; answer: string; optionIndex?: number; note?: string }
  | { kind: 'cancelled' };

/** Save as `details.question` on the tool result to show a question in the transcript. */
export interface QuestionTranscript {
  title: string;
  outcome: QuestionOutcome;
}

/** Pass to Pi's `ctx.ui.select`. Other UI hosts can ignore these options. */
export interface QuestionSelectOptions {
  allowCustomAnswer?: boolean;
  collectVotes: true;
  /** Called once before the select promise resolves, without changing its return value. */
  onQuestionResult?: (outcome: QuestionOutcome) => void;
}
