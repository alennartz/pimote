// Wire the VoiceOrchestrator together with its runtime dependencies at
// server boot time. Kept separate from `index.ts` so the wiring is
// testable and isolated from the plain HTTP/WS boot sequence.
//
// Returns `null` when voice is not configured. Speechmux is treated as an
// externally managed service (systemd, container, remote host, etc.); pimote
// no longer spawns it as a sidecar.

import type { PimoteConfig } from './config.js';
import type { PimoteConversationManager } from './conversation-manager.js';
import type { WsHandler } from './ws-handler.js';
import { createDefaultSpeechmuxClientFactory } from './voice/speechmux-client.js';
import { VoiceOrchestrator } from './voice-orchestrator.js';
import type { VoiceOrchestratorOptions, VoiceConversationBusResolver } from './voice-orchestrator.js';

/** Narrow registry surface the voice orchestrator needs at boot time.
 *  Avoids constructing a Proxy over the real Map. */
export interface VoiceClientRegistry {
  get(clientId: string): WsHandler | undefined;
}

export interface VoiceOrchestratorBootResult {
  orchestrator: VoiceOrchestrator;
  /** Tear down the orchestrator. Safe to call multiple times. */
  shutdown: () => Promise<void>;
}

/** True iff the config has the URLs needed to bind a voice call. */
export function isVoiceConfigured(config: PimoteConfig): boolean {
  return Boolean(config.voice?.speechmuxSignalUrl && config.voice?.speechmuxLlmWsUrl);
}

/**
 * Construct a VoiceOrchestrator backed by real seams:
 * - call-end notifications target the active holder through clientRegistry
 *
 * Auth on `/signal` is handled by Cloudflare Access at the edge, and
 * per-session TURN credentials are minted by speechmux and returned to the
 * PWA in its `/signal` `session` response. Pimote's orchestrator only
 * hands out the signalling URL.
 *
 * Returns `null` if voice is not configured \u2014 callers should skip all voice
 * wiring in that case.
 */
export function buildVoiceOrchestrator(args: {
  config: PimoteConfig;
  configSupplier?: () => PimoteConfig;
  alwaysCreate?: boolean;
  conversationManager: PimoteConversationManager;
  clientRegistry: VoiceClientRegistry;
  monitorQueue: NonNullable<VoiceOrchestratorOptions['monitorQueue']>;
}): VoiceOrchestratorBootResult | null {
  const { config, configSupplier, alwaysCreate, conversationManager } = args;

  if (!alwaysCreate && !isVoiceConfigured(config)) {
    return null;
  }

  const busResolver: VoiceConversationBusResolver = {
    getEventBus: (conversationId) => conversationManager.getAgent(conversationId)?.voiceBus ?? conversationManager.getSlot(conversationId)?.eventBusRef.current ?? null,
  };

  const orchestrator: VoiceOrchestrator = new VoiceOrchestrator({
    config,
    configSupplier,
    busResolver,
    monitorQueue: args.monitorQueue,
    preconnect: createDefaultSpeechmuxClientFactory(),
    notifyClientCallEnded: (clientId, event) => args.clientRegistry.get(clientId)?.sendToClient(event),
  });

  return {
    orchestrator,
    shutdown: async () => {
      await orchestrator.stop();
    },
  };
}
