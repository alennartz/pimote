// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { AnsiColorName, ResolvedTheme } from '@pimote/shared';
import { resolvedTheme } from '../../../shared/test/theme-fixtures.js';
import { cssColor, renderedColor, tokenElement } from '../test/rendering-fixtures.js';
import { ansiToHtml } from './ansi-to-html.js';

const terminalSlots: Array<{ role: AnsiColorName; foreground: number; background: number }> = [
  { role: 'black', foreground: 30, background: 40 },
  { role: 'red', foreground: 31, background: 41 },
  { role: 'green', foreground: 32, background: 42 },
  { role: 'yellow', foreground: 33, background: 43 },
  { role: 'blue', foreground: 34, background: 44 },
  { role: 'magenta', foreground: 35, background: 45 },
  { role: 'cyan', foreground: 36, background: 46 },
  { role: 'white', foreground: 37, background: 47 },
  { role: 'bright-black', foreground: 90, background: 100 },
  { role: 'bright-red', foreground: 91, background: 101 },
  { role: 'bright-green', foreground: 92, background: 102 },
  { role: 'bright-yellow', foreground: 93, background: 103 },
  { role: 'bright-blue', foreground: 94, background: 104 },
  { role: 'bright-magenta', foreground: 95, background: 105 },
  { role: 'bright-cyan', foreground: 96, background: 106 },
  { role: 'bright-white', foreground: 97, background: 107 },
];

function terminalTheme(id: string, offset: number): ResolvedTheme {
  const theme = resolvedTheme(id);
  terminalSlots.forEach(({ role }, index) => {
    theme.editor.terminal[role] = `#${(offset + index).toString(16).padStart(6, '0')}`;
  });
  return theme;
}

function installTerminalPalette(theme: ResolvedTheme): void {
  for (const [role, value] of Object.entries(theme.editor.terminal)) {
    document.documentElement.style.setProperty(`--pimote-terminal-${role}`, value);
  }
}

const terminalLight = terminalTheme('test/terminal-light', 0x12_34_00);
const terminalDark = terminalTheme('test/terminal-dark', 0x56_78_00);

function ansiElement(parent: HTMLElement, sequence: string): Element {
  parent.innerHTML = ansiToHtml(`${sequence}sample\u001b[0m`);
  expect(parent.textContent).toBe('sample');
  return tokenElement(parent, 'sample');
}

let parent: HTMLElement;

beforeEach(() => {
  parent = document.createElement('div');
  document.body.append(parent);
});

afterEach(() => {
  parent.remove();
  document.documentElement.removeAttribute('style');
});

describe('ANSI theme rendering', () => {
  for (const slot of terminalSlots) {
    for (const [kind, property] of [
      ['foreground', 'color'],
      ['background', 'background-color'],
    ] as const) {
      it(`renders ${slot.role} ${kind} from the active terminal palette`, () => {
        installTerminalPalette(terminalLight);
        const element = ansiElement(parent, `\u001b[${slot[kind]}m`);
        expect(renderedColor(element, property)).toBe(cssColor(terminalLight.editor.terminal[slot.role]));
        installTerminalPalette(terminalDark);
        expect(renderedColor(element, property)).toBe(cssColor(terminalDark.editor.terminal[slot.role]));
      });
    }
  }

  for (const [code, property] of [
    [38, 'color'],
    [48, 'background-color'],
  ] as const) {
    it(`preserves every indexed 256-color ${property} across themes`, () => {
      const originalBase = [
        '#000000',
        '#aa0000',
        '#00aa00',
        '#aa5500',
        '#0000aa',
        '#aa00aa',
        '#00aaaa',
        '#aaaaaa',
        '#555555',
        '#ff5555',
        '#55ff55',
        '#ffff55',
        '#5555ff',
        '#ff55ff',
        '#55ffff',
        '#ffffff',
      ];
      const cube = [0, 95, 135, 175, 215, 255];
      const samples = Array.from({ length: 256 }, (_, index) => index.toString().padStart(3, '0'));
      const input = samples.map((sample, index) => `\u001b[${code};5;${index}m${sample}\u001b[0m`).join('');
      for (const theme of [terminalLight, terminalDark]) {
        installTerminalPalette(theme);
        parent.innerHTML = ansiToHtml(input);
        expect(parent.textContent).toBe(samples.join(''));

        for (const [index, sample] of samples.entries()) {
          let expected: string;
          if (index < 16) {
            expected = originalBase[index];
          } else if (index < 232) {
            const n = index - 16;
            expected = `rgb(${cube[Math.floor(n / 36)]}, ${cube[Math.floor(n / 6) % 6]}, ${cube[n % 6]})`;
          } else {
            const level = 8 + (index - 232) * 10;
            expected = `rgb(${level}, ${level}, ${level})`;
          }
          const element = tokenElement(parent, sample);
          expect(renderedColor(element, property), `index ${index} in ${theme.id}`).toBe(cssColor(expected));
        }
      }
    });
  }
});
