import { obj } from '@earendil-works/pi-schema';
import type { Properties, Schema, StaticObject } from '@earendil-works/pi-schema';

export type PiToolParameters<T> = Schema<T> & { '~unsafe': T };

/** Build closed tool inputs while preserving pi-schema's inferred type in Pi's ToolDefinition. */
export function toolObject<const P extends Properties>(properties: P): PiToolParameters<StaticObject<P>> {
  // Pi's obj() omits the `~unsafe` brand required for its tool parameter inference.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Pi's branded Schema contract has no runtime guard or branded constructor.
  return obj(properties) as PiToolParameters<StaticObject<P>>;
}
