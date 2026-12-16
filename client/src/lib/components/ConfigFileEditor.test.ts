// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import { drainBodyScrollLockCleanup } from '../../test/bits-ui-cleanup.js';
import { EditorView } from '@codemirror/view';
import type { PimoteCommand, PimoteResponse } from '@pimote/shared';

// bits-ui popper layers expect browser APIs jsdom doesn't ship.
class TestResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver ??= TestResizeObserver as unknown as typeof ResizeObserver;
Element.prototype.scrollIntoView ??= () => {};

vi.mock('#lib/stores/connection.svelte.js', () => {
  // Module-scope stores register listeners (onEvent/onDisconnect/…) at import
  // time; answer any such call with a no-op spy.
  const base = { status: 'connected', send: vi.fn(async () => ({ success: true, data: {} })) };
  const connection = new Proxy<Record<string, unknown>>(base, {
    get(target, prop) {
      if (typeof prop !== 'string') {
        return undefined;
      }
      if (prop in target) {
        return target[prop];
      }
      const fn = vi.fn();
      target[prop] = fn;
      return fn;
    },
  });
  return { connection };
});

const { connection } = await import('#lib/stores/connection.svelte.js');
const { fileEditorStore } = await import('#lib/stores/file-editor.svelte.js');
const { default: ConfigFileEditor } = await import('./ConfigFileEditor.svelte');
const { default: TextBlock } = await import('./TextBlock.svelte');

let component: ReturnType<typeof mount> | undefined;

function respond(impl: (command: PimoteCommand) => PimoteResponse | Promise<PimoteResponse>): void {
  vi.mocked(connection.send).mockImplementation(async (command) => impl(command));
}

/** Renders the dialog, opens it on an AGENTS.md with `content`, and returns the live editor view. */
async function openEditor(content: string, opts: { exists?: boolean } = {}): Promise<EditorView> {
  const target = document.createElement('div');
  document.body.append(target);
  component = mount(ConfigFileEditor, { target });
  // Let the first render flush before driving the store externally.
  await tick();
  respond((command) => {
    if (command.type === 'file_get') {
      return { id: '1', success: true, data: { path: '/p/AGENTS.md', exists: opts.exists ?? true, content } };
    }
    return { id: '1', success: true, data: { path: '/p/AGENTS.md' } };
  });
  void fileEditorStore.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
  return editor();
}

/** Waits for the lazily-loaded CodeMirror editor and returns its view. */
async function editor(): Promise<EditorView> {
  await vi.waitFor(() => {
    if (!document.querySelector('.cm-editor')) {
      throw new Error('editor not mounted');
    }
  });
  const view = EditorView.findFromDOM(document.querySelector('.cm-editor') as HTMLElement);
  if (!view) {
    throw new Error('editor view not found');
  }
  return view;
}

function button(name: string): HTMLButtonElement {
  const match = [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === name || b.getAttribute('aria-label') === name);
  if (!match) {
    throw new Error(`button not found: ${name}`);
  }
  return match;
}

function tagInput(): HTMLInputElement | null {
  return document.querySelector('input[aria-label="Tag name"]');
}

function confirmDialog(): HTMLElement | null {
  return [...document.querySelectorAll<HTMLElement>('[role="dialog"]')].find((d) => d.textContent?.includes('Discard unsaved changes?')) ?? null;
}

/** The main editor dialog element (as opposed to the confirmation dialog). */
function editorDialog(): HTMLElement | null {
  return document.querySelector('.cm-editor')?.closest('[role="dialog"]') ?? null;
}

async function typeTag(tag: string): Promise<HTMLInputElement> {
  button('Wrap selection with a tag').click();
  await tick();
  const input = tagInput();
  if (!input) {
    throw new Error('tag input not shown');
  }
  input.value = tag;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await tick();
  return input;
}

beforeEach(() => {
  fileEditorStore.close();
});

afterEach(async () => {
  if (component) {
    await unmount(component);
  }
  component = undefined;
  document.body.innerHTML = '';
  vi.mocked(connection.send).mockReset();
  await drainBodyScrollLockCleanup();
});

describe('ConfigFileEditor', () => {
  it('keeps workspace drafts across tabs, guards hidden edits, and saves only changes', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(ConfigFileEditor, { target });
    const writes: Record<string, string> = {};
    respond((command) => {
      if (command.type === 'list_instruction_variants') {
        return { id: '1', success: true, data: { names: ['AGENTS.local.md', 'AGENTS.team.md'] } };
      }
      if (command.type === 'file_get') {
        const exists = command.path !== '/repo/AGENTS.md';
        return { id: '2', success: true, data: { path: command.path, exists, content: exists ? 'original' : '' } };
      }
      if (command.type === 'file_put') {
        writes[command.path] = command.content;
      }
      return { id: '3', success: true };
    });
    await fileEditorStore.openWorkspaceInstructions('/repo/');
    await editor();
    expect(button('AGENTS.md').getAttribute('aria-selected')).toBe('true');
    expect(button('Save all').disabled).toBe(true);

    button('AGENTS.local.md').click();
    await tick();
    const local = await editor();
    local.dispatch({ changes: { from: 0, insert: 'local ' } });
    await tick();
    button('AGENTS.team.md').click();
    await tick();
    const team = await editor();
    expect(team.state.doc.toString()).toBe('original');
    button('Cancel').click();
    await vi.waitFor(() => expect(confirmDialog()).not.toBeNull());
    button('Keep editing').click();
    await vi.waitFor(() => expect(confirmDialog()).toBeNull());
    team.dispatch({ changes: { from: 0, insert: 'team ' } });
    await tick();
    button('AGENTS.local.md').click();
    await tick();
    expect((await editor()).state.doc.toString()).toBe('local original');

    button('Save all').click();
    await vi.waitFor(() => expect(fileEditorStore.open).toBe(false));
    expect(writes).toEqual({ '/repo/AGENTS.local.md': 'local original', '/repo/AGENTS.team.md': 'team original' });
  });

  it('opens a linked source file only on click and saves edits back to its decoded path', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(ConfigFileEditor, { target });
    const message = mount(TextBlock, { target, props: { text: '[Review code](file:///tmp/my%20file%23.ts#L2)' } });
    const path = '/tmp/my file#.ts';
    respond((command) => {
      if (command.type === 'file_get') {
        return { id: '1', success: true, data: { path, exists: true, content: 'let a = 1;' } };
      }
      return { id: '2', success: true, data: { path } };
    });
    try {
      await tick();
      expect(connection.send).not.toHaveBeenCalled();
      button('Review code').click();
      const view = await editor();
      expect(connection.send).toHaveBeenCalledWith({ type: 'file_get', path });
      expect(view.state.doc.toString()).toBe('let a = 1;');
      expect(editorDialog()?.textContent).toContain(path);
      expect(editorDialog()?.querySelector('[aria-label="Wrap selection with a tag"]')).toBeNull();
      view.dispatch({ changes: { from: 8, to: 9, insert: '2' } });
      await tick();
      button('Save').click();
      await vi.waitFor(() => expect(fileEditorStore.open).toBe(false));
      expect(connection.send).toHaveBeenCalledWith({ type: 'file_put', path, content: 'let a = 2;' });
    } finally {
      await unmount(message);
    }
  });

  it('does not offer to create a missing linked file', async () => {
    component = mount(ConfigFileEditor, { target: document.body });
    respond(() => ({ id: '1', success: true, data: { path: '/gone.md', exists: false, content: '' } }));
    await fileEditorStore.openLinkedFile('/gone.md');
    await tick();
    expect(document.body.textContent).toContain('File not found');
    expect(button('Save').disabled).toBe(true);
  });

  it('opens the editor with content and title', async () => {
    await openEditor('# Hello\n');

    expect(fileEditorStore.open).toBe(true);
    expect(document.body.textContent).toContain('Agent instructions');
    expect(fileEditorStore.content).toBe('# Hello\n');
    expect(document.querySelector('.cm-editor')).not.toBeNull();
  });

  it('keeps line endings intact when opening a file', async () => {
    const content = 'line one\r\nline two\nline three\r\n';
    await openEditor(content);
    expect(fileEditorStore.content).toBe(content);
    expect(fileEditorStore.dirty).toBe(false);
  });

  it('preserves CRLF when editing a CRLF file', async () => {
    const view = await openEditor('one\r\ntwo\r\n');
    view.dispatch({ changes: { from: 3, insert: '\nnew' } });
    await tick();
    expect(fileEditorStore.content).toBe('one\r\nnew\r\ntwo\r\n');
  });

  it('tag button toggles the one-line input', async () => {
    await openEditor('text');
    expect(tagInput()).toBeNull();

    button('Wrap selection with a tag').click();
    await tick();
    expect(tagInput()).not.toBeNull();

    button('Wrap selection with a tag').click();
    await tick();
    expect(tagInput()).toBeNull();
  });

  it('Wrap applies wrapWithTag to the live selection', async () => {
    const view = await openEditor('# Hello world\n');
    view.dispatch({ selection: { anchor: 2, head: 7 } });

    await typeTag('note');
    button('Wrap').click();
    await tick();

    expect(view.state.doc.toString()).toBe('# <note>Hello</note> world\n');
    // Selection restores to the wrapped inner range.
    expect(view.state.selection.main.from).toBe(8);
    expect(view.state.selection.main.to).toBe(13);
    expect(fileEditorStore.dirty).toBe(true);
  });

  it('Enter in the tag input applies the wrap', async () => {
    const view = await openEditor('# Hello world\n');
    view.dispatch({ selection: { anchor: 2, head: 7 } });

    const input = await typeTag('note');
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick();

    expect(view.state.doc.toString()).toBe('# <note>Hello</note> world\n');
    // Enter wraps only — it must not submit the form and save.
    expect(vi.mocked(connection.send)).not.toHaveBeenCalledWith(expect.objectContaining({ type: 'file_put' }));
  });

  it('an invalid tag disables Wrap and inserts nothing', async () => {
    const view = await openEditor('# Hello\n');
    await typeTag('1bad');
    expect(button('Wrap').disabled).toBe(true);
    expect(view.state.doc.toString()).toBe('# Hello\n');
  });

  it('inserts an empty tag pair at the cursor when no text is selected', async () => {
    const view = await openEditor('# Hello\n');
    view.dispatch({ selection: { anchor: 0 } });

    await typeTag('tip');
    button('Wrap').click();
    await tick();

    expect(view.state.doc.toString()).toBe('<tip>\n\n</tip># Hello\n');
  });

  it('save writes the whole content and closes the dialog', async () => {
    const view = await openEditor('# Hello\n');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'edited' } });
    await tick();
    expect(fileEditorStore.dirty).toBe(true);

    button('Save').click();
    await vi.waitFor(() => expect(fileEditorStore.open).toBe(false));

    expect(vi.mocked(connection.send)).toHaveBeenCalledWith({
      type: 'file_put',
      path: '~/.pi/agent/AGENTS.md',
      content: 'edited',
    });
    expect(fileEditorStore.dirty).toBe(false);
  });

  it('cancel with unsaved changes asks for confirmation', async () => {
    const view = await openEditor('# Hello\n');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'edited' } });
    await tick();

    button('Cancel').click();
    await tick();
    await tick();
    expect(confirmDialog()).not.toBeNull();
    expect(fileEditorStore.open).toBe(true);

    button('Keep editing').click();
    await vi.waitFor(() => expect(confirmDialog()).toBeNull());
    expect(fileEditorStore.open).toBe(true);

    button('Cancel').click();
    await tick();
    await tick();
    expect(confirmDialog()).not.toBeNull();
    button('Discard').click();
    await tick();
    await tick();
    expect(fileEditorStore.open).toBe(false);
  });

  it('clears the discard prompt and tag input when another file opens', async () => {
    const view = await openEditor('first');
    await typeTag('note');
    view.dispatch({ changes: { from: 0, insert: 'edit' } });
    button('Cancel').click();
    await vi.waitFor(() => expect(confirmDialog()).not.toBeNull());

    await fileEditorStore.openFile('/second.md', 'Second');
    await vi.waitFor(() => expect(confirmDialog()).toBeNull());
    expect(tagInput()).toBeNull();
    expect(fileEditorStore.open).toBe(true);
  });

  it('cancel without unsaved changes closes immediately', async () => {
    await openEditor('# Hello\n');

    button('Cancel').click();
    await tick();

    expect([...document.querySelectorAll('[role="dialog"]')].some((d) => d.textContent?.includes('Discard unsaved changes?'))).toBe(false);
    expect(fileEditorStore.open).toBe(false);
  });

  it('ctrl+shift+g reveals and focuses the tag input', async () => {
    await openEditor('# Hello\n');
    const dialog = document.querySelector('[role="dialog"]');
    if (!dialog) {
      throw new Error('dialog not found');
    }

    dialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));

    // Reveal is synchronous; focus lands after the input renders.
    await vi.waitFor(() => {
      const input = tagInput();
      if (!input) {
        throw new Error('tag input not shown');
      }
      expect(document.activeElement).toBe(input);
    });
  });

  it('ctrl+shift+g with the editor focused does not also trigger find-previous', async () => {
    const view = await openEditor('# Hello\n');

    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { key: 'G', ctrlKey: true, shiftKey: true, bubbles: true, cancelable: true }));
    await tick();

    // CodeMirror's Mod-Shift-g (find previous) must not open the search panel.
    expect(document.querySelector('.cm-panel')).toBeNull();
    expect(tagInput()).not.toBeNull();
  });

  it('escape with unsaved edits keeps the dialog open and asks for confirmation', async () => {
    const view = await openEditor('# Hello\n');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'edited' } });
    await tick();

    // Esc goes through bits-ui's own close path (unlike Cancel).
    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    await tick();

    // The editor dialog must stay open — not close and merely linger in the DOM.
    expect(editorDialog()?.getAttribute('data-state')).toBe('open');
    expect(confirmDialog()).not.toBeNull();
    expect(fileEditorStore.open).toBe(true);

    button('Keep editing').click();
    await vi.waitFor(() => expect(confirmDialog()).toBeNull());

    // The editor is still there with the unsaved edits intact.
    expect(document.querySelector('.cm-editor')).not.toBeNull();
    expect(editorDialog()?.getAttribute('data-state')).toBe('open');
    expect(fileEditorStore.open).toBe(true);
    expect(fileEditorStore.content).toBe('edited');
  });

  it('escape without unsaved changes closes the dialog', async () => {
    await openEditor('# Hello\n');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();

    expect(confirmDialog()).toBeNull();
    expect(fileEditorStore.open).toBe(false);
  });

  it('overlay click with unsaved edits keeps the dialog open and asks for confirmation', async () => {
    const view = await openEditor('# Hello\n');
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: 'edited' } });
    await tick();
    // bits-ui's dismissable layer attaches one tick after opening and debounces
    // outside interactions by 10ms — let both settle before clicking.
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    // Coordinates matter: bits-ui deems a click "truly outside" by rect bounds,
    // and jsdom rects are all zeros.
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500, clientY: 500 }));
    await vi.waitFor(() => expect(confirmDialog()).not.toBeNull());

    expect(editorDialog()?.getAttribute('data-state')).toBe('open');
    expect(fileEditorStore.open).toBe(true);
    expect(fileEditorStore.content).toBe('edited');
  });

  it('overlay click without unsaved changes closes the dialog', async () => {
    await openEditor('# Hello\n');
    await new Promise((resolve) => {
      setTimeout(resolve, 20);
    });

    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, clientX: 500, clientY: 500 }));
    await vi.waitFor(() => expect(fileEditorStore.open).toBe(false));
    expect(confirmDialog()).toBeNull();
  });

  it('keeps the editor unmounted and save disabled until the load completes', async () => {
    let resolveGet: (r: PimoteResponse) => void = () => {};
    const pendingGet = new Promise<PimoteResponse>((resolve) => {
      resolveGet = resolve;
    });
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(ConfigFileEditor, { target });
    await tick();
    respond((command) => {
      if (command.type === 'file_get' && command.path === '~/.config/pimote/config.json') {
        return { id: '1', success: true, data: { path: '/c', exists: false, content: '' } };
      }
      if (command.type === 'file_get') {
        return pendingGet;
      }
      return { id: '1', success: true, data: { path: '/p/AGENTS.md' } };
    });
    void fileEditorStore.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    await tick();
    await tick();

    // While the load is in flight nothing can be typed or saved.
    expect(document.querySelector('.cm-editor')).toBeNull();
    expect(button('Save').disabled).toBe(true);

    resolveGet({ id: '1', success: true, data: { path: '/p/AGENTS.md', exists: true, content: '# Hello\n' } });
    await editor();
    expect(button('Save').disabled).toBe(false);
  });

  it('disables save and hides the will-create hint after a failed load', async () => {
    const target = document.createElement('div');
    document.body.append(target);
    component = mount(ConfigFileEditor, { target });
    await tick();
    respond((command) => {
      if (command.type === 'file_get' && command.path === '~/.config/pimote/config.json') {
        return { id: '1', success: true, data: { path: '/c', exists: false, content: '' } };
      }
      return { id: '1', success: false, error: 'EACCES' };
    });
    void fileEditorStore.openFile('~/.pi/agent/AGENTS.md', 'Agent instructions');
    await vi.waitFor(() => expect(fileEditorStore.error).toBe('EACCES'));
    await tick();

    expect(document.querySelector('.cm-editor')).toBeNull();
    expect(button('Save').disabled).toBe(true);
    expect(document.body.textContent).not.toContain('New file — it will be created on save.');
  });
});
