import type { Extension } from '@codemirror/state';
import type { EditorLanguage } from './editor-language.js';

async function loadExtension(language: EditorLanguage): Promise<Extension> {
  switch (language) {
    case 'typescript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript({ typescript: true });
    }
    case 'javascript': {
      const { javascript } = await import('@codemirror/lang-javascript');
      return javascript();
    }
    case 'json': {
      const { json } = await import('@codemirror/lang-json');
      return json();
    }
    case 'python': {
      const { python } = await import('@codemirror/lang-python');
      return python();
    }
    case 'shell': {
      const [{ StreamLanguage }, { shell }] = await Promise.all([import('@codemirror/language'), import('@codemirror/legacy-modes/mode/shell')]);
      return StreamLanguage.define(shell);
    }
    case 'html': {
      const { html } = await import('@codemirror/lang-html');
      return html();
    }
    case 'xml': {
      const { xml } = await import('@codemirror/lang-xml');
      return xml();
    }
    case 'css': {
      const { css } = await import('@codemirror/lang-css');
      return css();
    }
    case 'markdown': {
      const { markdown } = await import('@codemirror/lang-markdown');
      return markdown();
    }
    case 'yaml': {
      const { yaml } = await import('@codemirror/lang-yaml');
      return yaml();
    }
    case 'sql': {
      const { sql } = await import('@codemirror/lang-sql');
      return sql();
    }
    case 'diff': {
      const [{ StreamLanguage }, { diff }] = await Promise.all([import('@codemirror/language'), import('@codemirror/legacy-modes/mode/diff')]);
      return StreamLanguage.define(diff);
    }
  }
}

const extensionCache = new Map<EditorLanguage, Promise<Extension>>();

export function getCodeMirrorLanguageExtension(language: EditorLanguage | null): Promise<Extension | undefined> {
  if (!language) {
    return Promise.resolve(undefined);
  }
  const cached = extensionCache.get(language);
  if (cached) {
    return cached;
  }
  const loading = loadExtension(language).catch((error: unknown) => {
    extensionCache.delete(language);
    throw error;
  });
  extensionCache.set(language, loading);
  return loading;
}
