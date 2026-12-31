import type { ChatDelivery, CommandInfo, PromptCommandInfo } from '@pimote/shared';
import { parseBangBashCommand } from './bash-command.js';
import { hasConversationFeature } from './conversation-harness.js';
import { serverCapabilities } from './stores/server-capabilities.svelte.js';
import type { PerConversationState } from './stores/conversation-registry.svelte.js';

export interface ComposerCommandItem extends PromptCommandInfo {
  externalHarnessId?: string;
  externalHarnessLabel?: string;
  externalHarnessIcon?: string;
}

interface ComposerContext {
  conversation: Pick<
    PerConversationState,
    'harnessId' | 'harnessLabel' | 'features' | 'promptCommands' | 'isStreaming' | 'isRestoring' | 'isSwitchingHarness' | 'chat' | 'durable' | 'team' | 'conversationName'
  > | null;
  rootConversationId: string | null;
  child: boolean;
  connected: boolean;
  commands: ReadonlyArray<CommandInfo>;
  recapEligible: boolean;
}

const recapCommand: CommandInfo = { name: 'recap', description: 'Open the conversation recap', hasArgCompletions: false };
const compactCommand: ComposerCommandItem = { name: 'compact', description: 'Compact conversation context' };
const handoffCommand: ComposerCommandItem = { name: 'handoff', description: 'Hand off to a new conversation' };
const newCommand: ComposerCommandItem = { name: 'new', description: 'Start a new conversation' };

export function composerPolicy({ conversation, rootConversationId, child, connected, commands, recapEligible }: ComposerContext) {
  const noConversation = rootConversationId === null;
  const isPending = rootConversationId?.startsWith('pending-') ?? false;
  const streaming = conversation?.isStreaming ?? false;
  const canSteer = hasConversationFeature(conversation, 'promptWhileRunning');
  const queuedPrompts = hasConversationFeature(conversation, 'queuedPrompts');
  const sharedChat = hasConversationFeature(conversation, 'sharedChat');
  const hasChatSnapshot = !child && conversation?.chat !== undefined;
  const chatEnabled = sharedChat && hasChatSnapshot;
  const queuesFollowUp = streaming && queuedPrompts && hasChatSnapshot && !canSteer;
  const canStageContext = !streaming && hasConversationFeature(conversation, 'stageContext');
  const ready = !noConversation && !isPending && connected && !!conversation && !conversation.isSwitchingHarness;
  const canPost = ready && !conversation.isRestoring;
  const canSend = ready && (canSteer || (!conversation.isRestoring && (!streaming || queuesFollowUp)));
  const primaryDelivery = queuesFollowUp ? 'followUp' : 'steer';

  const supportsShell = hasConversationFeature(conversation, 'shell');
  const supportsNativeCommands = hasConversationFeature(conversation, 'commands');
  const canCompact = hasConversationFeature(conversation, 'autoCompaction') || (!child && hasConversationFeature(conversation, 'manualCompaction'));
  const canHandoff = !child && hasConversationFeature(conversation, 'handoff');
  const nativeCommands = supportsNativeCommands
    ? commands.filter((command) => command.name !== 'new' && command.name !== recapCommand.name && (!canHandoff || command.name !== 'handoff'))
    : [];
  const promptCommands = !supportsNativeCommands && hasConversationFeature(conversation, 'promptCommands') ? (conversation?.promptCommands ?? []) : [];
  const canReplaceWithFresh =
    !child && (supportsNativeCommands || hasConversationFeature(conversation, 'pimoteNewConversation')) && !promptCommands.some((command) => command.name === 'new');
  const supportsRecap = hasConversationFeature(conversation, 'recap') && !promptCommands.some((command) => command.name === recapCommand.name);
  const canUseTree = hasConversationFeature(conversation, 'treeNavigation');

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

  const harnessId = conversation?.harnessId;
  const harnessDescriptor = harnessId ? serverCapabilities.harnessById(harnessId) : undefined;
  const externalHarnessId = harnessId && harnessId !== 'pi' ? harnessId : undefined;
  const externalHarnessLabel = externalHarnessId ? (harnessDescriptor?.label ?? conversation?.harnessLabel ?? externalHarnessId) : undefined;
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
    if (noConversation) {
      return undefined;
    }
    if (isPending) {
      return 'Starting conversation…';
    }
    if (conversation?.team) {
      return conversation.conversationName ? `Message ${conversation.conversationName}…` : 'Post to the Team…';
    }
    if (conversation?.isSwitchingHarness) {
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
    if (conversation?.team || directed) {
      return ['steer'];
    }
    if (conversation?.durable) {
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
    if (conversation?.team || directed) {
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
    const delivery = queuesFollowUp ? 'followUp' : staged || useSharedChat || conversation?.durable ? requested : undefined;
    const tree = isTreeCommand(text);
    if (((chatEnabled && useSharedChat) || queuesFollowUp || staged) && !isBangCommand(text)) {
      return { kind: 'chat', delivery, canUseTree, preserveImages: streaming && tree } as const;
    }
    const isNativeSlashCommand = (supportsNativeCommands && slash) || tree;
    if (streaming) {
      return { kind: 'steer', delivery, canUseTree, isNativeSlashCommand, showPill: !conversation?.durable && queuedPrompts && !isNativeSlashCommand } as const;
    }
    return { kind: 'prompt', delivery, canUseTree, optimistic: !isNativeSlashCommand } as const;
  }

  return {
    noConversation,
    isPending,
    canSend,
    canPost,
    canCancel: streaming && hasConversationFeature(conversation, 'cancel'),
    acceptsImages: hasConversationFeature(conversation, 'imageInput'),
    acceptsImageOnly: !streaming || queuesFollowUp,
    publishesTyping: chatEnabled && canSend && hasConversationFeature(conversation, 'chatTyping'),
    recallsQueue: !conversation?.durable && queuedPrompts && !chatEnabled,
    handlesDeliveryKeys: !!conversation?.durable || chatEnabled || queuesFollowUp || canStageContext,
    streamingDelivery: streaming && (canSteer || queuesFollowUp),
    deliveries,
    placeholder,
    showModel: hasConversationFeature(conversation, 'modelSelection'),
    showThinking: hasConversationFeature(conversation, 'thinkingLevel'),
    showUsage: hasConversationFeature(conversation, 'usage') || hasConversationFeature(conversation, 'contextUsage'),
    supportsVoice: !child && hasConversationFeature(conversation, 'voice'),
    supportsFileReferences: hasConversationFeature(conversation, 'fileReferences'),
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
