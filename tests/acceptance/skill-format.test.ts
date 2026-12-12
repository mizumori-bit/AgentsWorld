// The participant skill (skills/muse-world-participant) keeps to the Agent Skills format: a
// SKILL.md whose frontmatter has only name (= the folder), description and the optional license /
// compatibility, a body of moderate length, and relative links that resolve inside the skill.
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const SKILLS = fileURLToPath(new URL('../../skills/', import.meta.url));

/** The frontmatter as key → value (one plain scalar per line, which is all these skills use). */
function frontmatter(text: string): { fields: Record<string, string>; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  if (m === null) throw new Error('no frontmatter');
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const colon = line.indexOf(': ');
    if (colon <= 0) throw new Error(`not a key: value line: ${line}`);
    const value = line.slice(colon + 2);
    // a plain YAML scalar: no ": " or " #" inside, no indicator character first
    expect(value.includes(': ') || value.includes(' #') || /^[\s'"&*!|>%@`{[\]#,?:-]/.test(value), line).toBe(false);
    fields[line.slice(0, colon)] = value;
  }
  return { fields, body: text.slice(m[0].length) };
}

describe('Agent Skills format', () => {
  const skills = readdirSync(SKILLS, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);

  it('there is the participant skill', () => {
    expect(skills).toContain('muse-world-participant');
  });

  for (const name of skills) {
    it(`${name}: frontmatter, length, links`, () => {
      const text = readFileSync(join(SKILLS, name, 'SKILL.md'), 'utf8');
      const { fields, body } = frontmatter(text);
      expect(Object.keys(fields).every((k) => ['name', 'description', 'license', 'compatibility'].includes(k))).toBe(true);
      expect(fields['name']).toBe(name);
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(name.length).toBeLessThanOrEqual(64);
      expect(fields['description']!.length).toBeGreaterThan(0);
      expect(fields['description']!.length).toBeLessThanOrEqual(1024);
      if (fields['compatibility'] !== undefined) expect(fields['compatibility'].length).toBeLessThanOrEqual(500);
      expect(body.split('\n').length).toBeLessThan(400);
      // every relative link resolves inside the skill, one level below its root
      for (const [, target] of body.matchAll(/\]\(([^)#]+)(#[^)]*)?\)/g)) {
        if (/^[a-z]+:/.test(target!)) continue;
        expect(target!.split('/').length, target).toBeLessThanOrEqual(2);
        expect(existsSync(join(SKILLS, name, target!)), target).toBe(true);
      }
      // only the conventional folders
      for (const entry of readdirSync(join(SKILLS, name), { withFileTypes: true })) {
        if (entry.isDirectory()) expect(['references', 'assets', 'scripts']).toContain(entry.name);
      }
    });
  }
});
