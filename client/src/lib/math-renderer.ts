import type { default as Katex } from 'katex';

type KatexModule = { default: typeof Katex };

let katexModule: KatexModule | null = null;
let katexLoading: Promise<KatexModule> | null = null;

/** Load KaTeX and its stylesheet only when the first equation closes. */
function ensureKatex(): Promise<KatexModule> {
  if (katexModule) {
    return Promise.resolve(katexModule);
  }

  katexLoading ??= Promise.all([import('katex'), import('katex/dist/katex.min.css')])
    .then(([module]) => {
      katexModule = module;
      return module;
    })
    .catch((error: unknown) => {
      katexLoading = null;
      throw error;
    });

  return katexLoading;
}

export function mountLatex(host: HTMLElement, source: string): (() => void) | undefined {
  const expression = source.trim();
  if (!expression) {
    return;
  }
  const node = host.ownerDocument.createElement('equation-block');
  node.className = 'pan-x';
  node.textContent = expression;
  host.append(node);
  const renderer = createMathRenderer();
  renderer.render(node, true);
  return () => renderer.dispose();
}

export interface MathRenderer {
  render(node: HTMLElement, displayMode: boolean): void;
  dispose(): void;
}

/**
 * Render completed streaming-markdown equation nodes without touching open
 * equations. KaTeX replaces the node contents only after the parser closes it.
 */
export function createMathRenderer(): MathRenderer {
  const lifecycle = { disposed: false };

  return {
    render(node, displayMode) {
      const source = node.textContent ?? '';
      void ensureKatex()
        .then(({ default: katex }) => {
          if (lifecycle.disposed) {
            return;
          }

          try {
            katex.render(source, node, {
              displayMode,
              throwOnError: true,
              trust: false,
              maxExpand: 1000,
              maxSize: 1000,
            });
          } catch {
            // KaTeX clears the node before parsing, even when parsing fails.
            node.textContent = source;
          }
        })
        .catch(() => {
          // Keep the source text readable if the optional math chunk fails to load.
        });
    },
    dispose() {
      lifecycle.disposed = true;
    },
  };
}
