export function cssColor(value: string): string {
  const probe = document.createElement('span');
  probe.style.color = value;
  return probe.style.color;
}

export function renderedColor(element: Element, property: 'color' | 'background-color' = 'color'): string {
  const style = getComputedStyle(element);
  let value = style.getPropertyValue(property).trim();
  if (property === 'background-color' && style.background.trim().startsWith('var(')) {
    value = style.background.trim();
  }
  const variable = /^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/.exec(value);
  if (variable) {
    value = getComputedStyle(document.documentElement).getPropertyValue(variable[1]).trim() || variable[2] || '';
  }
  return cssColor(value);
}

export function tokenElement(root: HTMLElement, text: string): Element {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (node.parentElement && node.textContent?.includes(text)) {
      return node.parentElement;
    }
  }
  throw new Error(`Text not rendered: ${text}`);
}
