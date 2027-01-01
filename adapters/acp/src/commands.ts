import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type { ExternalPromptCommand } from '@pimote/sdk/pimote';

export interface ParsedPromptCommands {
  promptCommands: ReadonlyArray<ExternalPromptCommand>;
  supportsNativeCompact: boolean;
}

export function readPromptCommands(commands: ReadonlyArray<AvailableCommand>): ParsedPromptCommands {
  let supportsNativeCompact = false;
  const promptCommands: Array<ExternalPromptCommand> = [];
  for (const { name, description, input } of commands) {
    if (name.toLowerCase() === 'compact') {
      supportsNativeCompact = true;
      continue;
    }
    promptCommands.push(input ? { name, description, argumentHint: input.hint } : { name, description });
  }
  return { promptCommands, supportsNativeCompact };
}

export function samePromptCommands(left: ReadonlyArray<ExternalPromptCommand>, right: ReadonlyArray<ExternalPromptCommand>): boolean {
  return (
    left.length === right.length &&
    left.every(({ name, description, argumentHint }, index) => {
      const command = right[index];
      return name === command.name && description === command.description && argumentHint === command.argumentHint;
    })
  );
}
