// Adapted from vercel-labs/agent-browser, packages/dashboard/src/lib/viewport-keyboard.ts.
// Copyright Vercel, Inc. Apache-2.0 (see client/static/licenses/agent-browser.txt). Unused helpers removed.
export interface KeyEventLike {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  getModifierState?: (key: string) => boolean;
}

type KeyInfo = { text?: string; keyCode: number };
const KEY_INFO = new Map<string, KeyInfo>(
  Object.entries({
    Enter: { text: '\r', keyCode: 13 },
    Tab: { text: '\t', keyCode: 9 },
    Backspace: { text: '\b', keyCode: 8 },
    Escape: { keyCode: 27 },
    ArrowLeft: { keyCode: 37 },
    ArrowUp: { keyCode: 38 },
    ArrowRight: { keyCode: 39 },
    ArrowDown: { keyCode: 40 },
    Delete: { keyCode: 46 },
    Home: { keyCode: 36 },
    End: { keyCode: 35 },
    PageUp: { keyCode: 33 },
    PageDown: { keyCode: 34 },
  }),
);

const CODE_KEY_INFO = new Map(
  Object.entries({
    Space: 32,
    Minus: 189,
    Equal: 187,
    BracketLeft: 219,
    BracketRight: 221,
    Backslash: 220,
    Semicolon: 186,
    Quote: 222,
    Backquote: 192,
    Comma: 188,
    Period: 190,
    Slash: 191,
    ShiftLeft: 16,
    ShiftRight: 16,
    ControlLeft: 17,
    ControlRight: 17,
    AltLeft: 18,
    AltRight: 18,
    MetaLeft: 91,
    MetaRight: 92,
    Insert: 45,
  }),
);

function printableKeyCode(key: string): number {
  if (key.length !== 1) {
    return 0;
  }
  const code = key.charCodeAt(0);
  if (code >= 65 && code <= 90) {
    return code;
  }
  if (code >= 97 && code <= 122) {
    return code - 32;
  }
  if (code >= 48 && code <= 57) {
    return code;
  }
  switch (key) {
    case ' ':
      return 32;
    case ';':
    case ':':
      return 186;
    case '=':
    case '+':
      return 187;
    case ',':
    case '<':
      return 188;
    case '-':
    case '_':
      return 189;
    case '.':
    case '>':
      return 190;
    case '/':
    case '?':
      return 191;
    case '`':
    case '~':
      return 192;
    case '[':
    case '{':
      return 219;
    case '\\':
    case '|':
      return 220;
    case ']':
    case '}':
      return 221;
    case "'":
    case '"':
      return 222;
    default:
      return 0;
  }
}

export function vkCodeForEvent(e: KeyEventLike): number {
  const { code } = e;
  if (/^Key[A-Z]$/.test(code)) {
    return code.charCodeAt(3);
  }
  if (/^Digit[0-9]$/.test(code)) {
    return 48 + Number(code[5]);
  }
  if (/^Numpad[0-9]$/.test(code)) {
    return 96 + Number(code[6]);
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return 111 + Number(code.slice(1));
  }
  const fromCode = CODE_KEY_INFO.get(code);
  if (fromCode !== undefined) {
    return fromCode;
  }
  const info = KEY_INFO.get(e.key);
  if (info) {
    return info.keyCode;
  }
  return printableKeyCode(e.key);
}

export function macKeyCommands(e: KeyEventLike): Array<string> | undefined {
  if (!e.metaKey) {
    return undefined;
  }
  const shift = e.shiftKey;
  const key = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  switch (key) {
    case 'a':
      return ['selectAll'];
    case 'c':
      return ['copy'];
    case 'x':
      return ['cut'];
    case 'v':
      return ['paste'];
    case 'z':
      return shift ? ['redo'] : ['undo'];
    case 'ArrowLeft':
      return [shift ? 'moveToBeginningOfLineAndModifySelection' : 'moveToBeginningOfLine'];
    case 'ArrowRight':
      return [shift ? 'moveToEndOfLineAndModifySelection' : 'moveToEndOfLine'];
    case 'ArrowUp':
      return [shift ? 'moveToBeginningOfDocumentAndModifySelection' : 'moveToBeginningOfDocument'];
    case 'ArrowDown':
      return [shift ? 'moveToEndOfDocumentAndModifySelection' : 'moveToEndOfDocument'];
    case 'Backspace':
      return ['deleteToBeginningOfLine'];
    default:
      return undefined;
  }
}

function matchesPlainCodeChar(e: KeyEventLike): boolean {
  if (/^Key[A-Z]$/.test(e.code)) {
    return e.key.length === 1 && e.key.toUpperCase() === e.code[3];
  }
  if (/^Digit[0-9]$/.test(e.code)) {
    return e.key === e.code[5];
  }
  return false;
}

export function shouldSuppressKeyText(e: KeyEventLike): boolean {
  if (e.metaKey) {
    return true;
  }
  if (e.ctrlKey && !e.altKey) {
    return true;
  }
  if (e.altKey) {
    if (e.getModifierState?.('AltGraph')) {
      return false;
    }
    return matchesPlainCodeChar(e);
  }
  return false;
}

export function keyModifiers(e: KeyEventLike): number {
  let m = 0;
  if (e.altKey) {
    m |= 1;
  }
  if (e.ctrlKey) {
    m |= 2;
  }
  if (e.metaKey) {
    m |= 4;
  }
  if (e.shiftKey) {
    m |= 8;
  }
  return m;
}

export function buildKeyboardInputMessage(e: KeyEventLike, eventType: string) {
  const info = KEY_INFO.get(e.key);
  const suppressText = shouldSuppressKeyText(e);
  const isDown = eventType === 'keyDown' || eventType === 'rawKeyDown';
  const text = isDown && !suppressText ? (info?.text ?? (Array.from(e.key).length === 1 ? e.key : undefined)) : undefined;
  const resolvedEventType = eventType === 'keyDown' && text === undefined ? 'rawKeyDown' : eventType;
  const commands = isDown ? macKeyCommands(e) : undefined;
  let modifiers = keyModifiers(e);
  // AltGr reports Ctrl+Alt (bits 1|2 = 3), but Chrome ignores `text` on keyDown
  // when Ctrl is set; strip Ctrl|Alt when forwarding printable AltGr text.
  if (resolvedEventType === 'keyDown' && text && (modifiers & 3) === 3) {
    modifiers &= ~3;
  }
  return {
    type: 'input_keyboard',
    eventType: resolvedEventType,
    key: e.key,
    code: e.code,
    text,
    windowsVirtualKeyCode: vkCodeForEvent(e),
    modifiers,
    commands,
  };
}
