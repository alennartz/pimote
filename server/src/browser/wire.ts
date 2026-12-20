import { Type as T } from 'typebox';
import type { TSchema } from 'typebox';
import { Value } from 'typebox/value';

// Strip extra fields even from the daemon: its dashboard stream also carries
// command arguments, console output, network events and other private data.
export function decode<Schema extends TSchema>(schema: Schema, json: string) {
  const parsed: unknown = JSON.parse(json);
  const message = Value.Clean(schema, parsed);
  if (Value.Check(schema, message)) {
    return message;
  }
}

const number = T.Number();
const text = T.String();
const optNumber = T.Optional(number);
const optText = T.Optional(text);
const coordinate = T.Number({ minimum: 0, maximum: 65_535 });
const point = { x: coordinate, y: coordinate };
const size = T.Integer({ minimum: 100, maximum: 4096 });

export const CliResponse = T.Object({
  success: T.Literal(true),
  data: T.Object({ connected: T.Optional(T.Boolean()), enabled: T.Optional(T.Boolean()), port: T.Optional(T.Integer({ minimum: 1, maximum: 65_535 })), cdpUrl: optText }),
});

export const StreamMessage = T.Union([
  T.Object({ type: T.Literal('status'), connected: T.Boolean(), viewportWidth: number, viewportHeight: number }),
  T.Object({ type: T.Literal('url'), url: text }),
  T.Object({ type: T.Literal('frame_clear') }),
  T.Object({
    type: T.Literal('frame'),
    seq: T.Integer(),
    data: text,
    metadata: T.Object({
      deviceWidth: number,
      deviceHeight: number,
      pageScaleFactor: optNumber,
      offsetTop: optNumber,
      scrollOffsetX: optNumber,
      scrollOffsetY: optNumber,
      timestamp: optNumber,
    }),
  }),
  T.Object({ type: T.Literal('tabs'), tabs: T.Array(T.Object({ tabId: text, targetId: optText, active: T.Boolean(), title: text, url: text })) }),
]);

const ack = T.Object({ type: T.Literal('ack'), seq: T.Integer() });

export const PreviewMessage = T.Union([ack, T.Object({ type: T.Literal('config'), maxFps: T.Union([T.Literal(2), T.Literal(5)]) })]);

export const ViewerMessage = T.Union([
  ack,
  T.Object({ type: T.Literal('security_key'), enabled: T.Boolean() }),
  T.Object({
    type: T.Literal('input_mouse'),
    ...point,
    eventType: T.Enum(['mouseMoved', 'mouseWheel', 'mousePressed', 'mouseReleased']),
    button: optText,
    buttons: optNumber,
    modifiers: optNumber,
    clickCount: optNumber,
    deltaX: optNumber,
    deltaY: optNumber,
  }),
  T.Object({
    type: T.Literal('input_keyboard'),
    eventType: T.Enum(['keyDown', 'keyUp', 'rawKeyDown', 'char']),
    modifiers: optNumber,
    key: optText,
    code: optText,
    text: optText,
    windowsVirtualKeyCode: optNumber,
    commands: T.Optional(T.Array(text)),
  }),
  T.Object({
    type: T.Literal('input_touch'),
    eventType: T.Enum(['touchStart', 'touchMove', 'touchEnd', 'touchCancel']),
    modifiers: optNumber,
    touchPoints: T.Array(T.Object({ ...point, id: optNumber }), { maxItems: 10 }),
  }),
  T.Object({ type: T.Literal('input_insert_text'), text }),
  T.Object({ type: T.Literal('inspect'), id: T.Integer(), ...point }),
  T.Object({ type: T.Enum(['back', 'forward', 'reload']) }),
  T.Object({ type: T.Literal('navigate'), url: T.String({ maxLength: 8192 }) }),
  T.Object({ type: T.Literal('switch_tab'), tabId: T.String({ pattern: '^t[0-9]+$' }) }),
  T.Object({ type: T.Literal('viewport'), width: size, height: size }),
]);
