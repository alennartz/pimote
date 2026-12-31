# DR-015: Full-screen calling mode for mobile direct calls

## Status

Accepted for direct calls in the mobile web client. Desktop direct calls keep the chat open, and Voice Interpreter calls use the call bar.

## Context

A thin status strip worked for early voice calls, but it left the chat interactive when a phone was being used without looking. Mobile direct calls need to show the same transcript at a glance without accidental taps or keeping a separate transcript pipeline in sync.

## Decision

For mobile direct calls, show the conversation and call state above a read-only transcript. Put the gestures and their visible hints in a dedicated bottom zone. A tap toggles mute, an upward swipe hangs up, and a downward swipe aborts the current run without ending the call. Give distinct audio feedback for mute and unmute and confirm abort with a cue; the loss of call audio already signals hangup.

We rejected an interactive transcript because pocket or palm contact should do nothing. Push-to-talk changes the phone-call model, and a walk-back gesture cannot specify what to undo without looking. Keep walk-back in the voice pipeline (DR-014). More gestures or hidden hints make the controls harder to remember, and sounds for every state change would interrupt speech.

## Consequences

- Mobile direct calls share conversation rendering but intentionally suppress transcript interactions. Desktop direct calls use the composer call control and `VoiceCallBar` without replacing the transcript. The interpreter also uses the call bar on mobile.
- Abort uses the ordinary conversation abort command, not the persisted voice-interrupt entry. The call ends separately.
- The gesture cap and non-interactive transcript trade flexibility for fewer accidental actions.
