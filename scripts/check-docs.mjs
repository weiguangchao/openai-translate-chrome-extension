import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';

const problems = [];
const vendored = existsSync('skills-lock.json')
  ? Object.keys(JSON.parse(readFileSync('skills-lock.json', 'utf8')).skills).map(
      (name) => `.agents/skills/${name}/`,
    )
  : [];
const tracked = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '*.md'], {
  encoding: 'utf8',
})
  .split('\n')
  .filter((file) => file && existsSync(file) && !file.startsWith('node_modules/'))
  .filter((file) => !vendored.some((prefix) => file.startsWith(prefix)));
const agents = readFileSync('AGENTS.md', 'utf8');
const agentFacing = tracked.filter((file) => /^(AGENTS\.md|docs\/|\.agents\/)/.test(file));

function files(folder) {
  return readdirSync(folder).flatMap((name) => {
    const entry = path.join(folder, name);
    return statSync(entry).isDirectory() ? files(entry) : [entry];
  });
}
const code = ['src', 'scripts', 'tests', 'e2e', '.github', '.agents']
  .flatMap(files)
  .filter((file) => !file.endsWith('.md'))
  .concat(['eslint.config.mjs', 'package.json'])
  .map((file) => readFileSync(file, 'utf8'))
  .join('\n');

const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replace(/[`*_~]/g, '')
    .replace(/[^\p{L}\p{N}\s-]/gu, '')
    .replace(/\s/g, '-');
const anchors = (file) =>
  new Set(
    [
      ...readFileSync(file, 'utf8')
        .replace(/```[\s\S]*?```/g, '')
        .matchAll(/^#+\s+(.+)$/gm),
    ].map(([, title]) => slug(title)),
  );

for (const file of tracked) {
  const text = readFileSync(file, 'utf8').replace(/```[\s\S]*?```/g, '');
  for (const [, target] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^[a-z]+:/i.test(target)) continue;
    const [where, anchor] = target.split('#');
    const resolved = where ? path.join(path.dirname(file), decodeURI(where)) : file;
    if (!existsSync(resolved)) problems.push(`${file}: link ${target} does not resolve`);
    else if (anchor && resolved.endsWith('.md') && !anchors(resolved).has(anchor))
      problems.push(`${file}: link ${target} names no heading in ${resolved}`);
  }
}

for (const file of agentFacing) {
  const text = readFileSync(file, 'utf8');
  for (const [, token] of text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`\n]+)`/g)) {
    if (/^(src|tests|e2e|scripts|docs|public|\.github|\.agents)\/[\w./-]+$/.test(token)) {
      if (!existsSync(token)) problems.push(`${file}: \`${token}\` does not exist`);
    } else if (/^local\/[\w-]+$/.test(token)) {
      if (!code.includes(`'${token.slice('local/'.length)}'`))
        problems.push(`${file}: ESLint rule \`${token}\` does not exist`);
    } else if (/^[a-z]+[A-Z]\w*$|^[A-Z][a-z]+[A-Z]\w*$|^[A-Z]+_[A-Z_]+$/.test(token)) {
      if (!new RegExp(`\\b${token}\\b`).test(code))
        problems.push(`${file}: \`${token}\` is not in the code`);
    }
  }
}

for (const folder of ['.agents/skills', '.claude/skills'].filter((item) => existsSync(item)))
  for (const name of readdirSync(folder)) {
    const skill = path.join(folder, name);
    if (!existsSync(skill)) {
      problems.push(`${skill} is a broken link`);
      continue;
    }
    const manifest = path.join(realpathSync(skill), 'SKILL.md');
    if (!existsSync(manifest)) continue;
    const declared = readFileSync(manifest, 'utf8')
      .match(/^name:\s*(.+)$/m)?.[1]
      .trim();
    if (declared !== name) problems.push(`${manifest} declares name ${declared}, not ${name}`);
  }

const glossary = agents.split(/^## Glossary\s*$/m)[1]?.split(/^## /m)[0] ?? '';
for (const line of glossary.split('\n'))
  if (/\d/.test(line.replace(/`[^`]*`/g, '')))
    problems.push(`The glossary copies a value; name the constant instead: ${line.trim()}`);

if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
console.log(
  `Documentation check passed: links, anchors, skills and code references resolve in ${tracked.length} Markdown files.`,
);
