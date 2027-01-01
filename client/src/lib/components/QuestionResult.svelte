<script lang="ts">
  import type { QuestionTranscript } from '@pimote/shared';
  import Check from '@lucide/svelte/icons/check';
  import ChevronRight from '@lucide/svelte/icons/chevron-right';
  import MessageCircleQuestionMark from '@lucide/svelte/icons/message-circle-question-mark';
  import ParticipantIcon from '#lib/agents/ParticipantIcon.svelte';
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
  const rankedChoices = $derived(outcome?.kind === 'shared' ? [...outcome.choices].sort((a, b) => b.votes.length - a.votes.length) : []);
</script>

<div class="question" role="group" aria-labelledby={titleId}>
  <div class="prompt">
    <div class="question-icon"><MessageCircleQuestionMark size={17} aria-hidden="true" /></div>
    <div class="prompt-body">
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
      <div class="response-label"><Check size={13} aria-hidden="true" /> Final votes</div>
      <ul class="choices" aria-label="Voting results">
        {#each rankedChoices as choice, index (index)}
          <li>
            <span class="answer">{choice.answer}</span>
            <ul class="voters" aria-label="Voters">
              {#each choice.votes as vote, index (index)}
                <li class:annotated={vote.note}>
                  <span class="username"><ParticipantIcon kind="human" id={vote.username} class="size-[11px] shrink-0" />{vote.username}</span>
                  {#if vote.note}<q class="note">{vote.note}</q>{/if}
                </li>
              {/each}
            </ul>
          </li>
        {/each}
      </ul>
    </div>
  {:else if outcome?.kind === 'solo'}
    <div class="response" role="group" aria-label="Answer">
      <div class="response-label" aria-hidden="true"><Check size={13} aria-hidden="true" /> Answer</div>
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
    overflow-wrap: anywhere;
  }

  .prompt {
    display: flex;
    align-items: center;
    gap: 7px;
  }

  .prompt-body {
    min-width: 0;
  }

  .question-icon {
    display: grid;
    flex: 0 0 22px;
    height: 20px;
    place-items: center;
    color: var(--primary);
  }

  .question-title {
    font-size: 15px;
    font-weight: 500;
    line-height: 1.35;
  }

  .question-options {
    font-size: 0.85rem;
  }

  .question-options summary {
    display: flex;
    width: fit-content;
    min-height: 28px;
    align-items: center;
    gap: 4px;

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

  .response-label {
    display: flex;
    align-items: center;
    gap: 5px;
    margin-bottom: 10px;
    color: var(--status-connected);
    font-weight: 650;
    font-size: 12px;
  }

  .choices,
  .voters {
    margin: 0;
    padding: 0;
    list-style: none;
  }

  .answer,
  .option-label,
  .username {
    font-weight: 600;
  }

  .note,
  .answer,
  .question-title {
    white-space: pre-wrap;
  }

  .note {
    display: block;
  }

  .question-options,
  .response,
  .status {
    margin: 6px 0 0 29px;
  }

  .status,
  .question-options summary {
    color: color-mix(in srgb, var(--foreground) 68%, transparent);
    font-size: 12px;
  }

  .answer {
    font-size: 16px;
  }

  .choices > li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 7px 10px;
  }

  .choices > li + li {
    margin-top: 20px;
  }

  .voters {
    display: contents;
  }

  .username {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2px 9px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--primary) 13%, transparent);
    color: var(--primary);
    font-size: 12px;
    font-weight: 500;
    line-height: 18px;
  }

  .annotated {
    order: 1;
    flex-basis: 100%;
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin-inline-start: 3px;
    padding-inline-start: 12px;
    border-inline-start: 1px solid var(--border);
  }

  .annotated .username {
    flex: 0 0 auto;
    max-width: 40%;
  }

  .note {
    font-size: 13px;
    color: color-mix(in srgb, var(--foreground) 80%, transparent);
  }
  @media (pointer: coarse), (max-width: 40rem) {
    .question-options summary {
      min-height: 40px;
    }
  }
</style>
