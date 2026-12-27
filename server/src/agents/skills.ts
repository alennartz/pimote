import { formatSkillsForPrompt, loadSkills } from '@earendil-works/pi-coding-agent';
import { defineExtension, section } from '@earendil-works/pi-durable';

export function loadAgentSkills(cwd: string, skillPaths: Array<string>) {
  if (!skillPaths.length) {
    return;
  }
  const { skills, diagnostics } = loadSkills({ cwd, agentDir: cwd, skillPaths, includeDefaults: false });
  if (diagnostics.length) {
    throw new Error(`Invalid Agent skills: ${diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ')}`);
  }
  const prompt = formatSkillsForPrompt(skills);
  return defineExtension({ name: 'pimote-skills', sections: [section('skills', () => prompt, { tag: false })] });
}
