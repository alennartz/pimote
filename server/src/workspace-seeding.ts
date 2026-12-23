/**
 * Shared `AGENTS.md` renderers and `memory.md` stub for workspace creation
 * and hub materialization.
 */

/** Shipped `memory.md` stub, written beside a persona `AGENTS.md` when the
 *  file is absent. */
export const MEMORY_STUB = '# Memory\n\nDurable notes for this persona. Update this file as you learn.\n';

/** The persona-marker front-matter block (`---` delimited, no trailing
 *  newline). Values are JSON-quoted — JSON strings are valid YAML double-
 *  quoted scalars — so `parsePersonaFrontMatter` round-trips them exactly on
 *  one line each. */
export function personaFrontMatter(name: string, description: string): string {
  return ['---', 'kind: persona', `name: ${JSON.stringify(name)}`, `description: ${JSON.stringify(description)}`, '---'].join('\n');
}

/** One optional body section: a blank line plus the trimmed text plus its
 *  trailing newline; empty when the text is blank. */
function bodySection(text: string): string {
  const trimmed = text.trim();
  return trimmed ? `\n${trimmed}\n` : '';
}

/** Persona `AGENTS.md` text: marker front matter plus the verbatim (trimmed)
 *  persona body. Pure: input in, text out. */
export function personaAgentsMd(name: string, description: string, personaText: string): string {
  return `${personaFrontMatter(name, description)}\n${bodySection(personaText)}`;
}

/** Code-workspace `AGENTS.md` text: a `# <name>` heading plus the (trimmed) body. */
export function codeWorkspaceAgentsMd(name: string, body: string): string {
  return `# ${name}\n${bodySection(body)}`;
}
