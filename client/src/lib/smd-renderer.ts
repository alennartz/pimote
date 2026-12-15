/**
 * Custom streaming-markdown renderer with code highlighting and math rendering.
 *
 * Wraps smd's default_renderer to highlight fenced code _while it streams_:
 * each `add_text` into a <code> element (re)schedules a throttled re-highlight
 * over the full buffer, and `end_token` forces a final synchronous flush. The
 * language class is set by smd's set_attr(LANG) call; we read the hljs language
 * id from that `language-<id>` class rather than threading separate state.
 * Completed equation nodes are handed to the lazy KaTeX renderer at the same
 * token-closing seam; open equations remain source text while they stream.
 *
 * Safe because smd holds references to elements only (never text nodes) and
 * inside a fence only ever appends text: replacing the <code> element's
 * children (what highlighting does) never corrupts smd's node stack — the next
 * append adds a fresh text node onto the same stable <code>, and the next
 * highlight pass re-reads the full `textContent` and rebuilds.
 */
import { Attr, Token, default_add_text, default_add_token, default_end_token, default_renderer, default_set_attr } from 'streaming-markdown';
import type { Default_Renderer, Default_Renderer_Data } from 'streaming-markdown';
import { createIncrementalHighlighter } from './code-highlight.js';
import { createMathRenderer } from './math-renderer.js';
import { setCopyIcon } from './copy-icon.js';
import { isMobileViewport } from './mobile-viewport.svelte.js';
import { shouldNavigateStaticReportInCurrentTab } from './static-report-navigation.js';

/**
 * Read the hljs language id from a code element's class list. smd applies the
 * fence info-string as a bare class (e.g. `typescript`); we also support the
 * `language-<id>` convention. The `hljs` class we add ourselves is ignored.
 */
function languageFromCodeEl(codeEl: HTMLElement): string | null {
  for (const cls of codeEl.classList) {
    if (cls === 'hljs') {
      continue;
    }
    return cls.startsWith('language-') ? cls.slice('language-'.length) : cls;
  }
  return null;
}

// Absolute http(s)/mailto URLs, or a root-relative path (`/s/slug/`).
// Protocol-relative (`//host`) is deliberately excluded — it leaves the
// origin — as are all other schemes (`javascript:`, `data:`, ...).
const SAFE_URL_PATTERN = /^(?:https?:\/\/|mailto:|\/[^/])/i;
// HTTP(S) pages and same-origin root-relative pages open in a new tab, except
// static reports on mobile, which stay in the current tab.
const NEW_TAB_URL_PATTERN = /^(?:https?:\/\/|\/[^/])/i;

/** Root-relative URLs outside the conversation's working directory belong to the web app. */
function linkedFilePath(href: string, cwd?: string | null): string | null {
  const fileUrl = /^file:\/\/\//i.test(href);
  const encoded = (fileUrl ? href.slice('file://'.length) : href).split(/[?#]/, 1)[0];
  if (!encoded || /^(?:\/\/|[a-z][a-z\d+.-]*:)/i.test(encoded) || /%2f/i.test(encoded)) {
    return null;
  }

  let path: string;
  try {
    path = decodeURIComponent(encoded);
  } catch {
    return null;
  }
  if (path.endsWith('/') || path.includes('\\') || path.includes('\0') || /[\r\n]/.test(path)) {
    return null;
  }
  if (fileUrl || path.startsWith('~/')) {
    return path;
  }
  if (!cwd?.startsWith('/')) {
    return null;
  }

  const base = cwd.replace(/\/+$/, '');
  if (path.startsWith('/')) {
    return base && path.startsWith(base + '/') ? path : null;
  }
  return `${base}/${path}`;
}

/**
 * Wrap a <pre> in a non-scrolling positioned container and attach a copy
 * button to that wrapper. The button is anchored to the wrapper (not <pre>),
 * so it stays put when the user scrolls the code horizontally. Idempotent:
 * skips re-wrapping / re-attaching if already done.
 */
function attachCopyButton(preEl: HTMLElement, codeEl: HTMLElement): void {
  let wrapper: HTMLElement;
  const parent = preEl.parentElement;
  const frame = preEl.closest<HTMLElement>('.code-block-wrapper');
  if (frame) {
    wrapper = frame;
  } else if (parent) {
    wrapper = document.createElement('div');
    wrapper.className = 'code-block-wrapper';
    parent.insertBefore(wrapper, preEl);
    wrapper.append(preEl);
  } else {
    return; // detached <pre> — nothing to anchor against
  }
  if (wrapper.querySelector(':scope > .code-copy-btn')) {
    return;
  }
  preEl.classList.add('code-block-with-copy');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'copy-button code-copy-btn';
  btn.setAttribute('aria-label', 'Copy code');
  btn.title = 'Copy code';
  setCopyIcon(btn, false);
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  btn.addEventListener('click', (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    void (async () => {
      try {
        await navigator.clipboard.writeText(codeEl.textContent ?? '');
        setCopyIcon(btn, true);
        btn.setAttribute('aria-label', 'Copied');
        btn.classList.add('copied');
        if (resetTimer) {
          clearTimeout(resetTimer);
        }
        resetTimer = setTimeout(() => {
          setCopyIcon(btn, false);
          btn.setAttribute('aria-label', 'Copy code');
          btn.classList.remove('copied');
        }, 1200);
      } catch {
        // Clipboard unavailable — leave button as-is.
      }
    })();
  });
  wrapper.append(btn);
}

interface RichFence {
  host: HTMLElement;
  preview(read: () => string): void;
  finish(source: string): (() => void) | undefined;
  discard(): void;
}

interface RendererOptions {
  mountScrollArea?: (host: HTMLElement, content: HTMLElement, label: string) => () => void;
  openBlock?: (language: string, wrapper: HTMLElement) => RichFence | undefined;
  mountImage?: (host: HTMLElement, src: string, alt: string) => () => void;
  openFile?: (path: string) => void;
  cwd?: string | null;
}

export function createRenderer(
  container: HTMLElement,
  { mountScrollArea, openBlock, mountImage, openFile, cwd }: RendererOptions = {},
): Default_Renderer & { dispose: () => void; preview: () => void; discardPreview: () => void } {
  const base = default_renderer(container);
  const highlighter = createIncrementalHighlighter();
  const mathRenderer = createMathRenderer();
  const mounted = new Map<HTMLElement, () => void>();
  type CodeBuffer = { chunks: Array<string>; language: string | null; fence?: RichFence; getText: () => string };
  const codeBuffers = new WeakMap<HTMLElement, CodeBuffer>();
  let open: CodeBuffer | undefined;
  function startBuffer(codeEl: HTMLElement) {
    codeEl.classList.add('hljs');
    const chunks: Array<string> = [];
    const language = languageFromCodeEl(codeEl);
    const wrapper = codeEl.closest<HTMLElement>('.code-block-wrapper');
    const buffer = {
      fence: language && wrapper ? openBlock?.(language, wrapper) : undefined,
      chunks,
      language,
      getText: () => {
        if (chunks.length > 1) {
          const joined = chunks.join('');
          chunks.length = 1;
          chunks[0] = joined;
        }
        return chunks[0] ?? '';
      },
    };
    codeBuffers.set(codeEl, buffer);
    open = buffer;
    return buffer;
  }

  function discardPreview() {
    open?.fence?.discard();
    open = undefined;
  }

  return {
    ...base,
    preview() {
      open?.fence?.preview(open.getText);
    },
    discardPreview,
    // Release the highlighter's trailing-edge timer. smd never calls this; the
    // owning component must call it on teardown so a pending re-highlight can't
    // fire into a detached node after the component is destroyed.
    dispose() {
      discardPreview();
      highlighter.dispose();
      mathRenderer.dispose();
      for (const dispose of mounted.values()) {
        dispose();
      }
      mounted.clear();
    },
    add_token(data, type) {
      default_add_token(data, type);
      const node = data.nodes[data.index];
      if (type === Token.Equation_Block || type === Token.Equation_Inline) {
        node.classList.add('pan-x');
      }
      if (!mountScrollArea) {
        return;
      }
      const code = type === Token.Code_Fence || type === Token.Code_Block;
      const content = code ? node.parentElement : type === Token.Table ? node : null;
      if (!content?.parentElement) {
        return;
      }
      const host = container.ownerDocument.createElement('div');
      host.className = code ? 'code-block-wrapper' : 'markdown-table-wrapper';
      content.before(host);
      mounted.set(host, mountScrollArea(host, content, code ? 'Code block' : 'Table'));
    },
    set_attr(data: Default_Renderer_Data, type: Attr, value: string) {
      if (type === Attr.Src && /^file:\/\/\//i.test(value.trim())) {
        value = '/api/images/file?' + new URLSearchParams({ url: value.trim() });
      }
      const node = data.nodes[data.index];
      if (type === Attr.Href && openFile) {
        const path = linkedFilePath(value.trim(), cwd);
        if (path) {
          const button = container.ownerDocument.createElement('button');
          button.type = 'button';
          button.className = 'file-link';
          button.title = `Open in editor: ${path}`;
          button.append(...node.childNodes);
          button.addEventListener('click', () => openFile(path));
          node.replaceWith(button);
          return;
        }
      }
      // Sanitize href/src to prevent javascript: and other dangerous URL schemes
      if (type === Attr.Href || type === Attr.Src) {
        if (!SAFE_URL_PATTERN.test(value.trim())) {
          return; // silently drop unsafe URLs
        }
      }
      if (type === Attr.Src && mountImage && node.localName === 'img' && !node.closest('a')) {
        const host = container.ownerDocument.createElement('span');
        node.replaceWith(host);
        mounted.set(host, mountImage(host, value, node.textContent || 'Image'));
        return;
      }
      default_set_attr(data, type, value);
      if (type === Attr.Lang && openBlock) {
        startBuffer(data.nodes[data.index]);
      }
      if (type === Attr.Href && NEW_TAB_URL_PATTERN.test(value.trim())) {
        const link = data.nodes[data.index];
        const staysInCurrentTab = shouldNavigateStaticReportInCurrentTab(value.trim(), isMobileViewport(), container.ownerDocument.location.origin);
        if (!staysInCurrentTab) {
          link.setAttribute('target', '_blank');
          link.setAttribute('rel', 'noopener noreferrer');
        }
      }
    },
    add_text(data: Default_Renderer_Data, text: string) {
      // Append the fresh text node first (smd holds element refs only).
      default_add_text(data, text);
      const node = data.nodes[data.index];
      // Inside a fenced/indented code block — buffer chunks so text is only
      // joined when the 100ms throttled highlight pass (or end_token flush) runs.
      if (node?.tagName === 'CODE' && node.parentElement?.tagName === 'PRE') {
        const codeEl = node;
        const buffer = codeBuffers.get(codeEl) ?? startBuffer(codeEl);
        buffer.chunks.push(text);
        if (!buffer.fence || (buffer.language === 'diff' && !buffer.fence.host.parentNode)) {
          highlighter.schedule(codeEl, buffer.getText, buffer.language);
        }
      }
    },
    end_token(data: Default_Renderer_Data) {
      const node = data.nodes[data.index];
      if (node?.localName === 'equation-inline' || node?.localName === 'equation-block') {
        mathRenderer.render(node, node.localName === 'equation-block');
      }
      // CODE_FENCE and CODE_BLOCK both create <pre><code> — force the final
      // highlight pass when the <code> closes.
      if (node?.tagName === 'CODE' && node.parentElement?.tagName === 'PRE') {
        const codeEl = node;
        codeEl.classList.add('hljs');
        const buffer = codeBuffers.get(codeEl);
        codeBuffers.delete(codeEl);
        const wrapper = codeEl.closest<HTMLElement>('.code-block-wrapper');
        open = undefined;
        if (buffer?.fence && wrapper) {
          const dispose = buffer.fence.finish(buffer.getText());
          if (dispose) {
            wrapper.remove();
            mounted.get(wrapper)?.();
            mounted.delete(wrapper);
            mounted.set(buffer.fence.host, dispose);
            return default_end_token(data);
          }
          highlighter.schedule(codeEl, buffer.getText, buffer.language);
        }
        try {
          highlighter.flush();
        } catch {
          // Leave code unhighlighted — don't let hljs errors corrupt smd's node stack
        }
        if (codeEl.parentElement) {
          attachCopyButton(codeEl.parentElement, codeEl);
        }
      }
      default_end_token(data);
    },
  };
}
