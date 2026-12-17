import { execFileSync } from "node:child_process";
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import path from "node:path";

const problems = [];
const vendored = existsSync("skills-lock.json")
  ? Object.keys(
      JSON.parse(readFileSync("skills-lock.json", "utf-8")).skills
    ).map((name) => `.agents/skills/${name}/`)
  : [];
const tracked = execFileSync(
  "git",
  ["ls-files", "-co", "--exclude-standard", "*.md"],
  {
    encoding: "utf-8",
  }
)
  .split("\n")
  .filter(
    (file) => file && existsSync(file) && !file.startsWith("node_modules/")
  )
  .filter((file) => !vendored.some((prefix) => file.startsWith(prefix)));
const agents = readFileSync("AGENTS.md", "utf-8");
const agentFacing = tracked.filter((file) =>
  /^(?:AGENTS\.md|docs\/|\.agents\/)/u.test(file)
);

const files = (folder) =>
  readdirSync(folder).flatMap((name) => {
    const entry = path.join(folder, name);
    return statSync(entry).isDirectory() ? files(entry) : [entry];
  });
const code = [
  ...["src", "scripts", "tests", "e2e", ".github", ".agents"]
    .flatMap(files)
    .filter((file) => !file.endsWith(".md")),
  "package.json",
]
  .map((file) => readFileSync(file, "utf-8"))
  .join("\n");

const slug = (heading) =>
  heading
    .trim()
    .toLowerCase()
    .replaceAll(/[`*_~]/gu, "")
    .replaceAll(/[^\p{L}\p{N}\s-]/gu, "")
    .replaceAll(/\s/gu, "-");
const anchors = (file) =>
  new Set(
    [
      ...readFileSync(file, "utf-8")
        .replaceAll(/```[\s\S]*?```/gu, "")
        .matchAll(/^#+\s+(?<title>.+)$/gmu),
    ].map(([, title]) => slug(title))
  );

for (const file of tracked) {
  const text = readFileSync(file, "utf-8").replaceAll(/```[\s\S]*?```/gu, "");
  for (const [, target] of text.matchAll(/\]\((?<target>[^)\s]+)\)/gu)) {
    if (/^[a-z]+:/iu.test(target)) {
      continue;
    }
    const [where, anchor] = target.split("#");
    const resolved = where
      ? path.join(path.dirname(file), decodeURI(where))
      : file;
    if (!existsSync(resolved)) {
      problems.push(`${file}: link ${target} does not resolve`);
    } else if (
      anchor &&
      resolved.endsWith(".md") &&
      !anchors(resolved).has(anchor)
    ) {
      problems.push(`${file}: link ${target} names no heading in ${resolved}`);
    }
  }
}

for (const file of agentFacing) {
  const text = readFileSync(file, "utf-8");
  for (const [, token] of text
    .replaceAll(/```[\s\S]*?```/gu, "")
    .matchAll(/`(?<token>[^`\n]+)`/gu)) {
    if (
      /^(?:src|tests|e2e|scripts|docs|public|\.github|\.agents)\/[\w./-]+$/u.test(
        token
      )
    ) {
      if (!existsSync(token)) {
        problems.push(`${file}: \`${token}\` does not exist`);
      }
    } else if (
      /^[a-z]+[A-Z]\w*$|^[A-Z][a-z]+[A-Z]\w*$|^[A-Z]+_[A-Z_]+$/u.test(token) &&
      !new RegExp(`\\b${token}\\b`, "u").test(code)
    ) {
      problems.push(`${file}: \`${token}\` is not in the code`);
    }
  }
}

for (const folder of [".agents/skills", ".claude/skills"].filter((item) =>
  existsSync(item)
)) {
  for (const name of readdirSync(folder)) {
    const skill = path.join(folder, name);
    if (!existsSync(skill)) {
      problems.push(`${skill} is a broken link`);
      continue;
    }
    const manifest = path.join(realpathSync(skill), "SKILL.md");
    if (!existsSync(manifest)) {
      continue;
    }
    const declared = /^name:\s*(?<name>.+)$/mu
      .exec(readFileSync(manifest, "utf-8"))?.[1]
      .trim();
    if (declared !== name) {
      problems.push(`${manifest} declares name ${declared}, not ${name}`);
    }
  }
}

const glossary =
  agents.split(/^## Glossary\s*$/mu)[1]?.split(/^## /mu)[0] ?? "";
for (const line of glossary.split("\n")) {
  if (/\d/u.test(line.replaceAll(/`[^`]*`/gu, ""))) {
    problems.push(
      `The glossary copies a value; name the constant instead: ${line.trim()}`
    );
  }
}

if (problems.length) {
  for (const problem of problems) {
    console.error(problem);
  }
  process.exit(1);
}
console.log(
  `Documentation check passed: links, anchors, skills and code references resolve in ${tracked.length} Markdown files.`
);
