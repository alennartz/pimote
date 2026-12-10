import type { SessionConfigOption } from '@agentclientprotocol/sdk';
import type { ExternalModelSelection } from '@pimote/sdk/pimote';

export interface ModelConfig {
  configId: string;
  selection: ExternalModelSelection;
}

export function readModelConfig(configOptions: ReadonlyArray<SessionConfigOption> | null | undefined): ModelConfig | undefined {
  const model = configOptions?.find((option) => option.type === 'select' && option.category === 'model');
  if (model?.type !== 'select') {
    return undefined;
  }
  const available = model.options.flatMap((option) => ('options' in option ? option.options : [option])).map(({ value, name }) => ({ id: value, name }));
  const current = available.find(({ id }) => id === model.currentValue);
  return current ? { configId: model.id, selection: { current, available } } : undefined;
}

export function sameModelSelection(left: ExternalModelSelection | undefined, right: ExternalModelSelection | undefined): boolean {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.current.id === right.current.id &&
    left.available.length === right.available.length &&
    left.available.every(({ id, name }, index) => id === right.available[index].id && name === right.available[index].name)
  );
}
