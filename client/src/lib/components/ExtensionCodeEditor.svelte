<script lang="ts">
  import { isMobileViewport } from '#lib/mobile-viewport.svelte.js';
  import { onMount } from 'svelte';
  import { EditorState, Compartment, Transaction, type Extension } from '@codemirror/state';
  import { EditorView, keymap } from '@codemirror/view';
  import { indentWithTab } from '@codemirror/commands';
  import { basicSetup } from 'codemirror';
  import { EDITOR_SURFACE_ROLES, SYNTAX_SCOPES, editorPropertyName, type EditorSurfaceRole, type ResolvedTheme, type SyntaxScope } from '@pimote/shared';
  import { createCodeMirrorTheme } from '#lib/codemirror-theme.js';
  import { themeRuntime } from '#lib/theme-runtime.svelte.js';
  import { getCodeMirrorLanguageExtension } from '#lib/codemirror-language.js';
  import type { EditorLanguage } from '#lib/editor-language.js';

  let {
    value = $bindable(''),
    language = null,
    autofocus = true,
    editorView = $bindable<EditorView | null>(null),
  }: {
    value?: string;
    language?: EditorLanguage | null;
    autofocus?: boolean;
    /** Seam for toolbars: the live CodeMirror view (selection + transactions). */
    editorView?: EditorView | null;
  } = $props();

  let host = $state<HTMLDivElement | null>(null);
  let syncedValue: string | undefined;
  let lineBreak = '\n';

  const languageCompartment = new Compartment();
  const themeCompartment = new Compartment();
  const terminalRoles = [
    'black',
    'red',
    'green',
    'yellow',
    'blue',
    'magenta',
    'cyan',
    'white',
    'bright-black',
    'bright-red',
    'bright-green',
    'bright-yellow',
    'bright-blue',
    'bright-magenta',
    'bright-cyan',
    'bright-white',
  ] as const;

  function cssTheme(): ResolvedTheme {
    const declared = <K extends SyntaxScope | EditorSurfaceRole>(tokens: readonly K[]): Record<K, string> =>
      Object.fromEntries(tokens.map((token) => [token, `var(${editorPropertyName(token)})`])) as Record<K, string>;
    const dark = typeof document !== 'undefined' && document.documentElement.classList.contains('dark');
    return {
      id: 'runtime/css',
      name: 'Runtime',
      source: 'builtin',
      colorScheme: dark ? 'dark' : 'light',
      ui: {} as ResolvedTheme['ui'],
      editor: {
        surface: declared(EDITOR_SURFACE_ROLES),
        syntax: declared(SYNTAX_SCOPES),
        terminal: Object.fromEntries(terminalRoles.map((role) => [role, `var(--pimote-terminal-${role})`])) as ResolvedTheme['editor']['terminal'],
      },
    };
  }

  let effectiveTheme = $derived(themeRuntime.activeTheme ?? cssTheme());

  function buildExtensions(theme: ResolvedTheme): Extension[] {
    const layoutTheme = EditorView.theme({
      '&': {
        height: '100%',
      },
      '.cm-editor': {
        height: '100%',
      },
      '.cm-scroller': {
        overflow: 'auto',
        fontFamily: 'var(--font-mono)',
        // JetBrains Mono Variable shapes `--` / `!!` as spacer+ligature pairs;
        // renderers that clip ligature ink to its advance drop the first
        // character visually. Command text must stay verbatim.
        fontVariantLigatures: 'none',
        lineHeight: '1.6',
      },
      '.cm-content': {
        padding: '1rem 0',
      },
      '.cm-line': {
        padding: '0 1rem',
      },
      '.cm-gutterElement': {
        padding: '0 0.75rem 0 0.5rem',
      },
      '.cm-focused': {
        outline: 'none',
      },
    });
    return [
      basicSetup,
      keymap.of([indentWithTab]),
      EditorView.lineWrapping,
      themeCompartment.of(createCodeMirrorTheme(theme)),
      layoutTheme,
      EditorView.updateListener.of((update) => {
        if (!update.docChanged || update.transactions.some((transaction) => transaction.annotation(Transaction.remote))) return;
        syncedValue = update.state.doc.sliceString(0, undefined, lineBreak);
        value = syncedValue;
      }),
      languageCompartment.of([]),
    ];
  }

  onMount(() => {
    if (!host) return;
    const editorHost = host;

    editorView = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: buildExtensions(effectiveTheme),
      }),
      parent: editorHost,
    });

    // CodeMirror handles Escape itself when an editor panel is open. Its
    // keymaps prevent the default action but do not stop the event from
    // reaching bits-ui's document-level Escape listener. Stop propagation only
    // after CodeMirror marks the actual event handled.
    const stopHandledEditorEscape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape' && event.defaultPrevented) {
        event.stopPropagation();
      }
    };
    editorHost.addEventListener('keydown', stopHandledEditorEscape);

    if (autofocus && !isMobileViewport()) {
      editorView.focus();
    }

    return () => {
      editorHost.removeEventListener('keydown', stopHandledEditorEscape);
      editorView?.destroy();
      editorView = null;
    };
  });

  $effect(() => {
    if (!editorView || value === syncedValue) return;
    syncedValue = value;
    lineBreak = /\r\n?|\n/.exec(value)?.[0] ?? '\n';
    const doc = editorView.state.toText(value);
    if (!doc.eq(editorView.state.doc)) {
      editorView.dispatch({
        changes: { from: 0, to: editorView.state.doc.length, insert: doc },
        annotations: Transaction.remote.of(true),
      });
    }
  });

  $effect(() => {
    const view = editorView;
    const currentLanguage = language;
    if (!view) return;

    if (!currentLanguage) {
      view.dispatch({ effects: languageCompartment.reconfigure([]) });
      return;
    }

    let cancelled = false;
    void getCodeMirrorLanguageExtension(currentLanguage)
      .then((extension) => {
        if (cancelled || editorView !== view) return;
        view.dispatch({
          effects: languageCompartment.reconfigure(extension ?? []),
        });
      })
      .catch(() => {
        // Keep plain-text editing available if an optional language chunk fails to load.
      });

    return () => {
      cancelled = true;
    };
  });

  $effect(() => {
    const theme = effectiveTheme;
    if (!editorView) return;
    editorView.dispatch({ effects: themeCompartment.reconfigure(createCodeMirrorTheme(theme)) });
  });
</script>

<div bind:this={host} class="extension-code-editor h-full min-h-0 w-full min-w-0 overflow-hidden"></div>
