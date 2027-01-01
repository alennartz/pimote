import { statSync } from 'node:fs';
import { join } from 'node:path';
import { formatSkillsForPrompt, loadSkills } from '@earendil-works/pi-coding-agent';
import { defineExtension, section } from '@earendil-works/pi-durable';

export function loadAgentSkills(cwd: string, configured: Array<string>) {
  const skillPaths = new Set(configured);
  const homeSkills = join(cwd, '.agents', 'skills');
  if (statSync(homeSkills, { throwIfNoEntry: false })?.isDirectory()) {
    skillPaths.add(homeSkills);
  }
  if (!skillPaths.size) {
    return;
  }
  const { skills, diagnostics } = loadSkills({ cwd, agentDir: cwd, skillPaths: [...skillPaths], includeDefaults: false });
  if (diagnostics.length) {
    throw new Error(`Invalid Agent skills: ${diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ')}`);
  }
  const prompt = formatSkillsForPrompt(skills);
  return defineExtension({ name: 'pimote-skills', sections: [section('skills', () => prompt, { tag: false })] });
}
