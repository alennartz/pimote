export const examples = [
  {
    id: 'overlap',
    title: 'Keep the overlap',
    prompt: 'Can you remove the Midnight theme?',
    question: 'Who should stop seeing it?',
    explanation: 'I see two possible meanings. Leave both checked to start only the work they share, or narrow it down. You can hold back individual changes.',
    hint: 'Uncheck one meaning. Newly available work stays on hold until you select it.',
    recipe: `meanings = pick plans all 1 "Possible meanings"
shared = every tasks plans meanings
relevant = any tasks plans meanings
start = pick shared all 0 "Start now"
split = except relevant shared
list split "Needs a decision"
hold = except relevant start
reply "Possible meanings" meanings.label
reply "Start now" start.label
reply "Hold" hold.label`,
    data: {
      plans: [
        { id: 'hide', label: 'Unlist Midnight', detail: 'People already using it keep their theme.' },
        { id: 'retire', label: 'Retire Midnight', detail: 'Everyone moves off it, including existing users.' },
      ],
      tasks: [
        { id: 'picker', label: 'Hide Midnight in the theme picker', plans: ['hide', 'retire'] },
        { id: 'docs', label: 'Remove Midnight from the setup guide', plans: ['hide', 'retire'] },
        { id: 'legacy', label: 'Test that saved Midnight profiles still load', detail: 'Unlist only', plans: ['hide'] },
        { id: 'migrate', label: 'Switch saved Midnight profiles to System', detail: 'Retire only', plans: ['retire'] },
        { id: 'remove', label: 'Delete the Midnight palette', detail: 'Retire only', plans: ['retire'] },
      ],
    },
  },
  {
    id: 'splice',
    title: 'Splice a counterexample',
    prompt: 'Fix duplicate messages after a reconnect.',
    question: 'When should two sends count as two?',
    explanation: 'A retry should deliver once. But you might send the same text again on purpose. Insert a second “OK” and see which rules preserve both intentions.',
    hint: 'Insert at 3s and set the window to 4s. Matching text is accepted again exactly when the window expires. Two messages arrive, but are they the right two?',
    recipe: `trace = splice events taps "Insert a second send"
window = range 1 10 5 "Text deduplication window" "s"
attempts = where trace intent
expected = where attempts deliberate
byText = unique attempts text window
byId = unique attempts key
compare intent expected "Every attempt" attempts "Match by text" byText "Same send ID" byId
reply "Reproduction" trace.step
reply "Expected deliveries" expected.intent
reply "Text window (seconds)" window
reply "Every attempt" attempts.intent
reply "By text" byText.intent
reply "By send ID" byId.intent`,
    data: {
      events: [
        {
          id: 'a',
          time: 0,
          label: 'Send “OK”',
          detail: 'The server saves A. Its receipt is lost.',
          step: '0s: send “OK” (A), lose receipt',
          intent: 'A',
          key: 'm1',
          text: 'OK',
          deliberate: true,
        },
        { id: 'drop', time: 1, label: 'Connection drops', step: '1s: disconnect' },
        { id: 'back', time: 2, label: 'Reconnect', detail: 'A is still pending on the phone.', step: '2s: reconnect' },
        { id: 'retry', time: 4, label: 'Automatic retry', detail: 'The phone resends A with its original ID.', step: '4s: retry A', intent: 'A', key: 'm1', text: 'OK' },
      ],
      taps: [3, 5, 9].map((time) => ({
        id: `b${time}`,
        time,
        label: 'Send “OK” again',
        detail: 'A new message, B, with a fresh ID.',
        step: `${time}s: deliberately send “OK” again (B)`,
        intent: 'B',
        key: 'm2',
        text: 'OK',
        deliberate: true,
      })),
    },
  },
];
