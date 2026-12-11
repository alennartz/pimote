<script lang="ts">
  import type { QuestionTranscript } from '@pimote/shared';
  import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';

  let { question }: { question: QuestionTranscript } = $props();
  const titleId = $props.id();
  let outcome = $derived(question.outcome);
</script>

<div class="question" role="group" aria-labelledby={titleId}>
  <div class="question-header">
    <MessageCircleQuestionMark size={16} aria-hidden="true" class="text-muted-foreground shrink-0" />
    <div id={titleId} class="question-title">{question.title}</div>
  </div>
  {#if outcome.kind === 'shared'}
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
  {:else if outcome.kind === 'solo'}
    <div class="solo">
      <span class="answer">{outcome.answer}</span>
      {#if outcome.note}<span class="note">{outcome.note}</span>{/if}
    </div>
  {:else}
    <p class="cancelled">No answer</p>
  {/if}
</div>

<style>
  .question {
    min-width: 0;
    margin: 0.25em 0;
    overflow-wrap: anywhere;
    border: 1px solid var(--border);
    border-radius: 6px;
    background: var(--surface-sunken);
  }

  .question-header {
    display: flex;
    align-items: baseline;
    gap: 8px;
    padding: 8px 12px;
  }

  .question-header :global(svg) {
    align-self: center;
  }

  .question-title,
  .answer,
  .username {
    font-weight: 600;
  }

  .choices,
  .voters {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .choices > li,
  .solo,
  .cancelled {
    margin: 0;
    padding: 8px 12px;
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
    padding: 1px 6px;
    border: 1px solid var(--border);
    border-radius: 999px;
  }

  .voters {
    display: grid;
    gap: 4px;
    margin-top: 4px;
  }

  .tally,
  .voters,
  .note,
  .cancelled {
    color: var(--muted-foreground);
    font-size: 0.875em;
  }

  .voters .note {
    font-size: inherit;
  }

  .note,
  .answer,
  .question-title {
    white-space: pre-wrap;
  }

  .note {
    display: block;
  }
</style>
