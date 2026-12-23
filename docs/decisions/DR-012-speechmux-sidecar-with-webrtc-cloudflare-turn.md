# DR-012: Speechmux with WebRTC over Cloudflare Realtime TURN

## Status

Accepted. Process supervision was removed in `58e2c99f`; deployments now run speechmux separately.

## Context

Voice requires full-duplex speech recognition and synthesis, barge-in, and NAT traversal. Speechmux already provides these and exposes a WebSocket backend contract that reports how much speech the caller heard before interrupting.

## Decision

Use speechmux as the voice engine and WebRTC with Cloudflare Realtime TURN for audio. Pimote plays the LLM role over speechmux’s WebSocket backend, so it can stop generating and walk back the unheard response when speechmux sends a rollback.

Browser Web Speech APIs lacked that interruption contract and could not be shared with the native Android client. Direct ASR and TTS integrations would make Pimote rebuild the same coordination. Peer-to-peer-only transport is unreliable on cellular networks; operating coturn would add monitoring and scaling work without a corresponding benefit over managed TURN.

## Consequences

- Speechmux’s backend frame shapes are an integration contract; changes require coordinated upgrades.
- The deployment runs and secures speechmux separately. Cloudflare Realtime TURN quotas and billing are deployment concerns.
