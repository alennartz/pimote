// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Compartment, EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { javascript } from '@codemirror/lang-javascript';
import { markdown } from '@codemirror/lang-markdown';
import { SYNTAX_SCOPES, editorPropertyName } from '@pimote/shared';
import type { ResolvedTheme } from '@pimote/shared';
import { resolvedTheme } from '../../../shared/test/theme-fixtures.js';
import { cssColor, renderedColor, tokenElement } from '../test/rendering-fixtures.js';
import { ensureHljs, highlightToHtml } from './code-highlight.js';
import { createCodeMirrorTheme } from './codemirror-theme.js';

const highlightStyles = readFileSync(join(import.meta.dirname, 'highlight-theme.css'), 'utf8');

const hosts: Array<HTMLElement> = [];
const styleElements: Array<HTMLStyleElement> = [];

function host(): HTMLElement {
  const element = document.createElement('div');
  document.body.append(element);
  hosts.push(element);
  return element;
}

function installThemeVariables(theme: ResolvedTheme): void {
  for (const [role, value] of Object.entries(theme.editor.surface)) {
    document.documentElement.style.setProperty(`--pimote-editor-${role}`, value);
  }
  for (const scope of SYNTAX_SCOPES) {
    document.documentElement.style.setProperty(editorPropertyName(scope), theme.editor.syntax[scope]);
  }
}

function codeTheme(id: string, background: string, comment: string, string: string, number: string): ResolvedTheme {
  const theme = resolvedTheme(id);
  theme.editor.surface.background = background;
  theme.editor.syntax.comment = comment;
  theme.editor.syntax['string.quoted'] = string;
  theme.editor.syntax['constant.numeric'] = number;
  return theme;
}

const light = codeTheme('test/light', '#f1f2f3', '#123456', '#234567', '#345678');
const dark = codeTheme('test/dark', '#101112', '#abcdef', '#bcdef0', '#cdef01');
const code = '// note\nconst value = "hello";\nconst count = 42;';

function expectSyntaxColors(root: HTMLElement, theme: ResolvedTheme): void {
  for (const [text, scope] of [
    ['// note', 'comment'],
    ['"hello"', 'string.quoted'],
    ['42', 'constant.numeric'],
  ] as const) {
    expect(renderedColor(tokenElement(root, text)), scope).toBe(cssColor(theme.editor.syntax[scope]));
  }
}

afterEach(() => {
  for (const element of hosts.splice(0)) {
    element.remove();
  }
  for (const element of styleElements.splice(0)) {
    element.remove();
  }
  document.documentElement.removeAttribute('style');
});

describe('CodeMirror theme rendering', () => {
  it('renders syntax and surface colors and updates a live editor when the theme changes', () => {
    const parent = host();
    const compartment = new Compartment();
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: code, extensions: [javascript(), compartment.of(createCodeMirrorTheme(light))] }),
    });
    try {
      expect(renderedColor(view.dom, 'background-color')).toBe(cssColor(light.editor.surface.background));
      expectSyntaxColors(view.dom, light);

      view.dispatch({ effects: compartment.reconfigure(createCodeMirrorTheme(dark)) });
      expect(view.state.doc.toString()).toBe(code);
      expect(renderedColor(view.dom, 'background-color')).toBe(cssColor(dark.editor.surface.background));
      expectSyntaxColors(view.dom, dark);
    } finally {
      view.destroy();
    }
  });

  it('renders markdown prose in the editor foreground and inline code in markup.raw', () => {
    const theme = resolvedTheme('test/markdown');
    theme.editor.surface.foreground = '#0a0b0c';
    theme.editor.syntax['markup.raw'] = '#7b2d8e';
    const parent = host();
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: 'plain words\n\nSmall `code span` here.\n', extensions: [markdown(), createCodeMirrorTheme(theme)] }),
    });
    try {
      expect(renderedColor(tokenElement(view.contentDOM, 'plain words'))).toBe(cssColor(theme.editor.surface.foreground));
      expect(renderedColor(tokenElement(view.contentDOM, 'code span'))).toBe(cssColor(theme.editor.syntax['markup.raw']));
    } finally {
      view.destroy();
    }
  });

  it('colours each heading level, the prose marks, and emphasis styles apart', () => {
    const theme = resolvedTheme('test/markdown');
    theme.editor.syntax['markup.punctuation'] = '#3a7f00';
    theme.editor.syntax['markup.heading.1'] = '#aa0000';
    theme.editor.syntax['markup.heading.2'] = '#0000aa';
    const parent = host();
    const view = new EditorView({
      parent,
      state: EditorState.create({
        doc: '# Title\n\n## Section\n\n- item with *emph* and **strong**\n',
        extensions: [markdown(), createCodeMirrorTheme(theme)],
      }),
    });
    try {
      expect(renderedColor(tokenElement(view.contentDOM, 'Title'))).toBe(cssColor(theme.editor.syntax['markup.heading.1']));
      expect(renderedColor(tokenElement(view.contentDOM, 'Section'))).toBe(cssColor(theme.editor.syntax['markup.heading.2']));
      expect(renderedColor(tokenElement(view.contentDOM, 'item with'))).toBe(cssColor(theme.editor.syntax['markup.list']));
      for (const mark of ['#', '##', '-'].flatMap((text) => [...view.contentDOM.querySelectorAll('span')].filter((span) => span.textContent === text))) {
        expect(renderedColor(mark), mark.textContent ?? '').toBe(cssColor(theme.editor.syntax['markup.punctuation']));
      }
      expect(getComputedStyle(tokenElement(view.contentDOM, 'emph')).fontStyle).toBe('italic');
      expect(['bold', '700']).toContain(getComputedStyle(tokenElement(view.contentDOM, 'strong')).fontWeight);
    } finally {
      view.destroy();
    }
  });

  it('fills search matches and marks the selected match with the selection', () => {
    const parent = host();
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: 'match selected', extensions: [createCodeMirrorTheme(light)] }),
    });
    const match = document.createElement('span');
    match.className = 'cm-searchMatch';
    match.textContent = 'match';
    const selected = document.createElement('span');
    selected.className = 'cm-searchMatch cm-searchMatch-selected';
    selected.textContent = 'selected';
    view.contentDOM.append(match, selected);
    try {
      const matchStyle = getComputedStyle(match);
      expect(matchStyle.backgroundColor).toBe(cssColor(light.editor.surface['search-match']));
      expect(getComputedStyle(match).textDecoration).not.toContain('underline');
      expect(renderedColor(selected, 'background-color')).toBe(cssColor(light.editor.surface.selection));
      expect(renderedColor(selected)).toBe(cssColor(light.editor.surface['selection-foreground']));
      expect(getComputedStyle(selected).textDecoration).not.toContain('underline');
    } finally {
      view.destroy();
    }
  });

  it('overrides CodeMirror’s focused selection layer with the theme selection color', () => {
    const parent = host();
    const view = new EditorView({
      parent,
      state: EditorState.create({ doc: 'selected text', extensions: [createCodeMirrorTheme(light)] }),
    });
    const layer = document.createElement('div');
    layer.className = 'cm-selectionLayer';
    const selection = document.createElement('div');
    selection.className = 'cm-selectionBackground';
    layer.append(selection);
    view.dom.querySelector('.cm-scroller')!.append(layer);
    view.dom.classList.add('cm-focused');
    try {
      expect(renderedColor(selection, 'background-color')).toBe(cssColor(light.editor.surface.selection));
    } finally {
      view.destroy();
    }
  });

  it('updates the editor color scheme when reconfigured', () => {
    const parent = host();
    const compartment = new Compartment();
    const view = new EditorView({
      parent,
      state: EditorState.create({ extensions: [compartment.of(createCodeMirrorTheme(light))] }),
    });
    try {
      expect(view.state.facet(EditorView.darkTheme)).toBe(false);
      view.dispatch({ effects: compartment.reconfigure(createCodeMirrorTheme(dark)) });
      expect(view.state.facet(EditorView.darkTheme)).toBe(true);
    } finally {
      view.destroy();
    }
  });
});

describe('Highlight.js theme rendering', () => {
  it('renders the same syntax roles and updates existing code when theme variables change', async () => {
    const style = document.createElement('style');
    style.textContent = highlightStyles;
    document.head.append(style);
    styleElements.push(style);
    const parent = host();
    const element = document.createElement('code');
    element.classList.add('hljs');
    parent.append(element);
    await ensureHljs();
    element.innerHTML = highlightToHtml(code, 'javascript');
    expect(element.textContent).toBe(code);

    installThemeVariables(light);
    expect(renderedColor(element, 'background-color')).toBe(cssColor(light.editor.surface.background));
    expectSyntaxColors(element, light);

    installThemeVariables(dark);
    expect(renderedColor(element, 'background-color')).toBe(cssColor(dark.editor.surface.background));
    expectSyntaxColors(element, dark);
  });
});
