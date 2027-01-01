import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ExternalModelSelection } from '@pimote/sdk/pimote';

export type SelectCategory = 'model' | 'thought_level';
export type SessionSettings = Partial<Record<SelectCategory, SelectConfig>>;

interface SelectConfig {
  configId: string;
  selection: ExternalModelSelection;
}

export function readSettings(configOptions: ReadonlyArray<SessionConfigOption> | null | undefined): SessionSettings {
  return {
    model: readSelectConfig(configOptions, 'model'),
    thought_level: readSelectConfig(configOptions, 'thought_level'),
  };
}

function readSelectConfig(configOptions: ReadonlyArray<SessionConfigOption> | null | undefined, category: SelectCategory): SelectConfig | undefined {
  const config = configOptions?.find((option) => option.type === 'select' && option.category === category);
  if (config?.type !== 'select') {
    return undefined;
  }
  const available = config.options.flatMap((option) => ('options' in option ? option.options : [option])).map(({ value, name }) => ({ id: value, name }));
  const current = available.find(({ id }) => id === config.currentValue);
  return current ? { configId: config.id, selection: { current, available } } : undefined;
}

export function sameSelection(left: ExternalModelSelection | undefined, right: ExternalModelSelection | undefined): boolean {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.current.id === right.current.id &&
    left.available.length === right.available.length &&
    left.available.every(({ id, name }, index) => id === right.available[index].id && name === right.available[index].name)
  );
}
