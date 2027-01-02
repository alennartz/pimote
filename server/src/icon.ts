import { createHash } from 'node:crypto';
import { SaxesParser } from 'saxes';
import { MAX_AGENT_ICON_BYTES } from '../../shared/dist/index.js';

function invalid(): never {
  throw new Error('Choose a valid, self-contained SVG without scripts or external references.');
}

export function iconRevision(svg: string): string {
  return createHash('sha256').update(svg).digest('hex');
}

export function encodedIcon(svg: string | undefined, revision: string): string {
  if (!svg || iconRevision(svg) !== revision) {
    throw new Error('Icon unavailable.');
  }
  validateIcon(svg);
  return Buffer.from(svg).toString('base64');
}

/** Reject active content and invalid XML even for hand-edited configs. Only render as an image. */
export function validateIcon(svg: string): void {
  if (typeof svg !== 'string' || Buffer.byteLength(svg) > MAX_AGENT_ICON_BYTES) {
    throw new Error(`Choose an SVG file up to ${MAX_AGENT_ICON_BYTES / 1024} KB.`);
  }
  const parser = new SaxesParser({ xmlns: true });
  let root = true;
  let stylesheet: string | undefined;
  // Keep local gradients, masks and simple class rules; reject CSS imports,
  // escapes and resource functions that could resolve outside the image.
  function checkStyle(value: string) {
    if (/[@\\]|\/\*|(?:image(?:-set)?|src)\s*\(|url\s*\((?!\s*['"]?#)/i.test(value)) {
      invalid();
    }
  }
  function appendStyle(text: string) {
    if (stylesheet !== undefined) {
      stylesheet += text;
    }
  }
  parser.on('text', appendStyle);
  parser.on('cdata', appendStyle);
  parser.on('closetag', () => {
    if (stylesheet !== undefined) {
      checkStyle(stylesheet);
      stylesheet = undefined;
    }
  });
  parser.on('error', invalid);
  parser.on('doctype', invalid);
  parser.on('processinginstruction', invalid);
  parser.on('opentag', (tag) => {
    if (root && (tag.local !== 'svg' || tag.uri !== 'http://www.w3.org/2000/svg')) {
      invalid();
    }
    root = false;
    if (stylesheet !== undefined || /^(script|foreignObject|iframe|object|embed|set|animate.*|discard)$/i.test(tag.local)) {
      invalid();
    }
    if (tag.local === 'style') {
      stylesheet = '';
    }
    for (const { local, value } of Object.values(tag.attributes)) {
      if (local === 'style' || /url|\\|(?:image(?:-set)?|src)\s*\(/i.test(value)) {
        checkStyle(value);
      }
      if (local === 'base' || /^on/i.test(local) || (/^(href|src)$/i.test(local) && !value.startsWith('#'))) {
        invalid();
      }
    }
  });
  parser.write(svg).close();
}
