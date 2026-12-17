import { execFileSync } from "node:child_process";

const title = process.env.PR_TITLE ?? "";
const body = process.env.PR_BODY ?? "";
const base = process.env.PR_BASE ?? "origin/main";
const changed = execFileSync("git", ["diff", "--name-only", `${base}...HEAD`], {
  encoding: "utf-8",
})
  .split("\n")
  .filter(Boolean);
const problems = [];

if (
  !/^(?:feat|fix|docs|chore|refactor|test|ci|perf|build|style|revert)(?:\([\w./-]+\))?!?: \S/u.test(
    title
  )
) {
  problems.push(
    `PR title "${title}" is not a conventional commit title, e.g. "fix(web): …"`
  );
}

const ui = changed.filter((file) =>
  /^src\/(?:ui|core\/overlay)|\.css$|^public\/.*\.(?:svg|png)$/u.test(file)
);
const images = body.match(/!\[[^\]]*\]\([^)]+\)|<img\s[^>]*src=/giu) ?? [];
if (ui.length && images.length < 2) {
  problems.push(
    `UI files changed (${ui.slice(0, 3).join(", ")}${ui.length > 3 ? ", …" : ""}); embed before and after images in the PR body`
  );
}

if (problems.length) {
  for (const problem of problems) {
    console.error(problem);
  }
  process.exit(1);
}
console.log("PR check passed.");
