import type { ChatDelivery, CommandInfo, PromptCommandInfo } from '@pimote/shared';
import { parseBangBashCommand } from './bash-command.js';
import { hasSessionFeature } from './session-harness.js';
import { serverCapabilities } from './stores/server-capabilities.svelte.js';
import type { PerSessionState } from './stores/session-registry.svelte.js';

export interface ComposerCommandItem extends PromptCommandInfo {
  externalHarnessId?: string;
  externalHarnessLabel?: string;
  externalHarnessIcon?: string;
}

interface ComposerContext {
  session: Pick<
    PerSessionState,
    'harnessId' | 'harnessLabel' | 'features' | 'promptCommands' | 'isStreaming' | 'isRestoring' | 'isSwitchingHarness' | 'chat' | 'durable' | 'team' | 'sessionName'
  > | null;
  rootSessionId: string | null;
  child: boolean;
  connected: boolean;
  commands: ReadonlyArray<CommandInfo>;
  recapEligible: boolean;
}

const recapCommand: CommandInfo = { name: 'recap', description: 'Open the conversation recap', hasArgCompletions: false };
const compactCommand: ComposerCommandItem = { name: 'compact', description: 'Compact conversation context' };
const handoffCommand: ComposerCommandItem = { name: 'handoff', description: 'Hand off to a new conversation' };
const newCommand: ComposerCommandItem = { name: 'new', description: 'Start a new conversation' };

export function composerPolicy({ session, rootSessionId, child, connected, commands, recapEligible }: ComposerContext) {
  const noSession = rootSessionId === null;
  const isPending = rootSessionId?.startsWith('pending-') ?? false;
  const streaming = session?.isStreaming ?? false;
  const canSteer = hasSessionFeature(session, 'promptWhileRunning');
  const queuedPrompts = hasSessionFeature(session, 'queuedPrompts');
  const sharedChat = hasSessionFeature(session, 'sharedChat');
  const hasChatSnapshot = !child && session?.chat !== undefined;
  const chatEnabled = sharedChat && hasChatSnapshot;
  const queuesFollowUp = streaming && queuedPrompts && hasChatSnapshot && !canSteer;
  const canStageContext = !streaming && hasSessionFeature(session, 'stageContext');
  const ready = !noSession && !isPending && connected && !!session && !session.isSwitchingHarness;
  const canPost = ready && !session.isRestoring;
  const canSend = ready && (canSteer || (!session.isRestoring && (!streaming || queuesFollowUp)));
  const primaryDelivery = queuesFollowUp ? 'followUp' : 'steer';

  const supportsShell = hasSessionFeature(session, 'shell');
  const supportsNativeCommands = hasSessionFeature(session, 'commands');
  const canCompact = hasSessionFeature(session, 'autoCompaction') || (!child && hasSessionFeature(session, 'manualCompaction'));
  const canHandoff = !child && hasSessionFeature(session, 'handoff');
  const nativeCommands = supportsNativeCommands
    ? commands.filter((command) => command.name !== 'new' && command.name !== recapCommand.name && (!canHandoff || command.name !== 'handoff'))
    : [];
  const promptCommands = !supportsNativeCommands && hasSessionFeature(session, 'promptCommands') ? (session?.promptCommands ?? []) : [];
  const canReplaceWithFresh = !child && (supportsNativeCommands || hasSessionFeature(session, 'pimoteNewSession')) && !promptCommands.some((command) => command.name === 'new');
  const supportsRecap = hasSessionFeature(session, 'recap') && !promptCommands.some((command) => command.name === recapCommand.name);
  const canUseTree = hasSessionFeature(session, 'treeNavigation');

  const interceptedExternalNames = new Set<string>();
  if (canCompact) {
    interceptedExternalNames.add('compact');
  }
  if (canHandoff) {
    interceptedExternalNames.add('handoff');
  }
  if (canReplaceWithFresh) {
    interceptedExternalNames.add('new');
  }
  if (supportsRecap) {
    interceptedExternalNames.add(recapCommand.name);
  }

  const harnessId = session?.harnessId;
  const harnessDescriptor = harnessId ? serverCapabilities.harnessById(harnessId) : undefined;
  const externalHarnessId = harnessId && harnessId !== 'pi' ? harnessId : undefined;
  const externalHarnessLabel = externalHarnessId ? (harnessDescriptor?.label ?? session?.harnessLabel ?? externalHarnessId) : undefined;
  const externalHarnessIcon = externalHarnessId ? harnessDescriptor?.icon : undefined;

  const externalPromptCommands: Array<ComposerCommandItem> = promptCommands
    .filter((command) => !interceptedExternalNames.has(command.name))
    .map((command) =>
      externalHarnessId
        ? {
            ...command,
            externalHarnessId,
            externalHarnessLabel,
            externalHarnessIcon,
          }
        : command,
    );

  const commandItems: Array<ComposerCommandItem> = [
    ...(supportsRecap && recapEligible ? [recapCommand] : []),
    ...(supportsNativeCommands ? nativeCommands : externalPromptCommands),
    ...(!supportsNativeCommands && canCompact ? [compactCommand] : []),
    ...(canHandoff ? [handoffCommand] : []),
    ...(!supportsNativeCommands && canReplaceWithFresh ? [newCommand] : []),
  ];

  function placeholder({ mobile, draft, done }: { mobile: boolean; draft: boolean; done: boolean }) {
    if (noSession) {
      return undefined;
    }
    if (isPending) {
      return 'Starting conversation…';
    }
    if (session?.team) {
      return session.sessionName ? `Message ${session.sessionName}…` : 'Post to the Team…';
    }
    if (session?.isSwitchingHarness) {
      return 'Switching harness…';
    }
    if (done) {
      return 'Type to continue…';
    }
    if (queuesFollowUp) {
      return 'Follow up…';
    }
    if (streaming && !canSteer) {
      return 'Turn in progress…';
    }
    if (mobile) {
      return streaming ? 'Steer the conversation…' : 'Send a message…';
    }
    if (streaming) {
      return 'Steer the agent…';
    }
    return draft ? 'Describe a task…' : 'Message the agent…';
  }

  // Switch editors as soon as the prefix is typed, even before there is a command to parse.
  function isBangCommand(text: string) {
    return supportsShell && text.trimStart().startsWith('!');
  }

  function nativeCommand(name: string) {
    return nativeCommands.find((item) => item.name === name);
  }

  function deliveries(input: string, directed = false): Array<ChatDelivery> {
    if (session?.team || directed) {
      return ['steer'];
    }
    if (session?.durable) {
      return streaming ? ['steer', 'followUp'] : ['steer'];
    }
    if (isBangCommand(input)) {
      return [primaryDelivery];
    }
    const text = input.trimStart();
    const canChooseDelivery = chatEnabled && queuedPrompts && canSteer;
    if (text.startsWith('/')) {
      if (!canChooseDelivery || !streaming) {
        return [primaryDelivery];
      }
      if (!supportsNativeCommands) {
        return localCommand(text) ? ['steer'] : ['steer', 'followUp'];
      }
      const name = text.slice(1).split(/\s+/, 1)[0];
      const command = nativeCommand(name);
      return command?.source === 'skill' || command?.source === 'prompt' ? ['steer', 'followUp'] : ['steer'];
    }
    if (canChooseDelivery && streaming) {
      return externalHarnessId ? ['steer', 'followUp'] : ['steer', 'followUp', 'nextTurn'];
    }
    return canChooseDelivery || canStageContext ? ['steer', 'nextTurn'] : [primaryDelivery];
  }

  function argumentHint(input: string) {
    const match = /^\/(\S+)\s/.exec(input);
    if (!match || interceptedExternalNames.has(match[1])) {
      return undefined;
    }
    return promptCommands.find((command) => command.name === match[1])?.argumentHint;
  }

  function localCommand(text: string) {
    const bash = supportsShell ? parseBangBashCommand(text) : null;
    if (bash) {
      return { kind: 'bash', ...bash } as const;
    }
    if (supportsRecap && /^\/recap(?:\s|$)/.test(text)) {
      return { kind: 'recap' } as const;
    }
    if (canReplaceWithFresh && /^\/new(?:\s|$)/.test(text)) {
      return { kind: 'new' } as const;
    }
    if (supportsNativeCommands && !child && (text === '/login' || text === '/logout')) {
      return { kind: 'login' } as const;
    }
    if (canCompact && /^\/compact(?:\s|$)/.test(text)) {
      return { kind: 'compact', customInstructions: text.slice('/compact'.length).trim() || undefined } as const;
    }
    if (canHandoff && /^\/handoff(?:\s|$)/.test(text)) {
      return { kind: 'handoff', prompt: text.slice('/handoff'.length).trim() || undefined } as const;
    }
  }

  function isTreeCommand(text: string) {
    return canUseTree && /^\/tree(?:\s|$)/i.test(text);
  }

  function isCommand(input: string) {
    const text = input.trim();
    return isBangCommand(text) || (text.startsWith('/') && (supportsNativeCommands || isTreeCommand(text) || !!localCommand(text)));
  }

  function submission(text: string, requested: ChatDelivery, directed = false) {
    if (session?.team || directed) {
      return { kind: 'chat', delivery: 'steer', canUseTree: false, preserveImages: false } as const;
    }
    const local = localCommand(text);
    if (local) {
      return local;
    }

    // A child can use the chat transport without a shared snapshot. It still
    // needs local optimistic entries and steering pills until the server echoes.
    const slash = text.startsWith('/');
    const useSharedChat = sharedChat && (canSteer || (chatEnabled && !streaming && !slash));
    const staged = requested === 'nextTurn';
    const delivery = queuesFollowUp ? 'followUp' : staged || useSharedChat || session?.durable ? requested : undefined;
    const tree = isTreeCommand(text);
    if (((chatEnabled && useSharedChat) || queuesFollowUp || staged) && !isBangCommand(text)) {
      return { kind: 'chat', delivery, canUseTree, preserveImages: streaming && tree } as const;
    }
    const isNativeSlashCommand = (supportsNativeCommands && slash) || tree;
    if (streaming) {
      return { kind: 'steer', delivery, canUseTree, isNativeSlashCommand, showPill: !session?.durable && queuedPrompts && !isNativeSlashCommand } as const;
    }
    return { kind: 'prompt', delivery, canUseTree, optimistic: !isNativeSlashCommand } as const;
  }

  return {
    noSession,
    isPending,
    canSend,
    canPost,
    canCancel: streaming && hasSessionFeature(session, 'cancel'),
    acceptsImages: hasSessionFeature(session, 'imageInput'),
    acceptsImageOnly: !streaming || queuesFollowUp,
    publishesTyping: chatEnabled && canSend && hasSessionFeature(session, 'chatTyping'),
    recallsQueue: !session?.durable && queuedPrompts && !chatEnabled,
    handlesDeliveryKeys: !!session?.durable || chatEnabled || queuesFollowUp || canStageContext,
    streamingDelivery: streaming && (canSteer || queuesFollowUp),
    deliveries,
    placeholder,
    showModel: hasSessionFeature(session, 'modelSelection'),
    showThinking: hasSessionFeature(session, 'thinkingLevel'),
    showUsage: hasSessionFeature(session, 'usage') || hasSessionFeature(session, 'contextUsage'),
    supportsVoice: !child && hasSessionFeature(session, 'voice'),
    supportsFileReferences: hasSessionFeature(session, 'fileReferences'),
    supportsNativeCommands,
    offersSlashSuggestions: supportsNativeCommands || canReplaceWithFresh || canCompact || canHandoff || externalPromptCommands.length > 0,
    isRecap: (name: string) => supportsRecap && name === recapCommand.name,
    nativeCommand,
    commandItems,
    isBangCommand,
    isCommand,
    argumentHint,
    submission,
  } as const;
}

export type ComposerPolicy = ReturnType<typeof composerPolicy>;
