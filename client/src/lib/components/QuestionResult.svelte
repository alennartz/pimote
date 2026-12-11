<script lang="ts">
  import type { QuestionTranscript } from '@pimote/shared';
  import Check from '@lucide/svelte/icons/check';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
  import type { QuestionOption } from '#lib/tool-call-rendering.js';

  let {
    title,
    options = [],
    outcome,
    pending = false,
    failed = false,
  }: {
    title: string;
    options?: ReadonlyArray<QuestionOption>;
    outcome?: QuestionTranscript['outcome'];
    pending?: boolean;
    failed?: boolean;
  } = $props();
  const titleId = $props.id();
</script>

<div class="question" role="group" aria-labelledby={titleId}>
  <div class="prompt">
    <div class="question-icon"><MessageCircleQuestionMark size={17} aria-hidden="true" /></div>
    <div class="prompt-body">
      <div class="eyebrow">Question</div>
      <div id={titleId} class="question-title">{title}</div>
    </div>
  </div>

  {#if options.length > 0}
    <details class="question-options">
      <summary>
        <ChevronRight size={14} aria-hidden="true" class="option-chevron" />
        {options.length}
        {options.length === 1 ? 'option' : 'options'}
      </summary>
      <ol>
        {#each options as option, index (index)}
          <li>
            <span class="option-label">{option.label}</span>
            {#if option.description}<span class="note">{option.description}</span>{/if}
          </li>
        {/each}
      </ol>
    </details>
  {/if}

  {#if outcome?.kind === 'shared'}
    <div class="response">
      <div class="eyebrow response-label"><Check size={13} aria-hidden="true" /> Final votes</div>
      <ul class="choices" aria-label="Voting results">
        {#each outcome.choices as choice, index (index)}
          <li>
            <div class="choice-header">
              <span class="answer">{choice.answer}</span>
              <span class="tally">{choice.votes.length} {choice.votes.length === 1 ? 'vote' : 'votes'}</span>
            </div>
            <ul class="voters" aria-label="Voters">
              {#each choice.votes as vote, index (index)}
                <li>
                  <span class="username">{vote.username}</span>
                  {#if vote.note}<span class="note">{vote.note}</span>{/if}
                </li>
              {/each}
            </ul>
          </li>
        {/each}
      </ul>
    </div>
  {:else if outcome?.kind === 'solo'}
    <div class="response" role="group" aria-label="Answer">
      <div class="eyebrow response-label" aria-hidden="true"><Check size={13} aria-hidden="true" /> Answer</div>
      <span class="answer">{outcome.answer}</span>
      {#if outcome.note}<span class="note">{outcome.note}</span>{/if}
    </div>
  {:else}
    <p class="status">{failed ? 'Question failed' : pending ? 'Awaiting answer' : 'No answer'}</p>
  {/if}
</div>

<style>
  .question {
    min-width: 0;
    margin: 0.5em 0;
    padding: 12px;
    overflow-wrap: anywhere;
    border: 1px solid var(--border);
    border-radius: 12px;
    background: var(--surface-sunken);
  }

  .prompt {
    display: flex;
    align-items: flex-start;
    gap: 10px;
  }

  .prompt-body {
    min-width: 0;
  }

  .question-icon {
    display: grid;
    flex: 0 0 32px;
    height: 32px;
    place-items: center;
    color: var(--foreground);
    background: var(--accent);
    border-radius: 9px;
  }

  .eyebrow {
    color: var(--muted-foreground);
    font-size: 0.72rem;
    font-weight: 650;
    letter-spacing: 0.045em;
    text-transform: uppercase;
  }

  .question-title {
    font-size: 1rem;
    font-weight: 650;
    line-height: 1.35;
  }

  .question-options {
    margin: 6px 0 0 36px;
    font-size: 0.85rem;
  }

  .question-options summary {
    display: flex;
    width: fit-content;
    min-height: 28px;
    align-items: center;
    gap: 4px;
    padding: 0 6px;
    color: var(--muted-foreground);
    border-radius: 5px;
    cursor: pointer;
    list-style: none;
  }

  .question-options summary::-webkit-details-marker {
    display: none;
  }

  .question-options summary:hover {
    color: var(--foreground);
    background: var(--accent);
  }

  .question-options[open] :global(.option-chevron) {
    transform: rotate(90deg);
  }

  .question-options ol {
    display: grid;
    gap: 5px;
    margin: 3px 0 0;
    padding-inline-start: 27px;
    list-style: decimal;
  }

  .question-options li::marker {
    color: var(--muted-foreground);
  }

  .response {
    margin-top: 10px;
    padding: 10px 12px;
    background: var(--background);
    border: 1px solid var(--border);
    border-radius: 8px;
  }

  .response-label {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 4px;
  }

  .choices,
  .voters {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .choices > li + li {
    margin-top: 8px;
    padding-top: 8px;
    border-top: 1px solid var(--border);
  }

  .choice-header {
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }

  .tally {
    flex-shrink: 0;
    padding: 1px 7px;
    border-radius: 999px;
    background: var(--accent);
    white-space: nowrap;
  }

  .voters {
    display: grid;
    gap: 4px;
    margin-top: 4px;
  }

  .answer,
  .option-label,
  .username {
    font-weight: 600;
  }

  .tally,
  .voters,
  .note,
  .status {
    font-size: 0.85rem;
  }

  .note,
  .status {
    color: var(--muted-foreground);
  }

  .note,
  .answer,
  .question-title {
    white-space: pre-wrap;
  }

  .note {
    display: block;
  }

  .status {
    margin: 6px 0 0 42px;
  }
</style>
