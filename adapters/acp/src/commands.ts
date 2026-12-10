import type { AvailableCommand } from '@agentclientprotocol/sdk';
import type { ExternalPromptCommand } from '@pimote/sdk/pimote';

export function readPromptCommands(commands: ReadonlyArray<AvailableCommand>): ReadonlyArray<ExternalPromptCommand> {
  return commands.map(({ name, description, input }) => (input ? { name, description, argumentHint: input.hint } : { name, description }));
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
