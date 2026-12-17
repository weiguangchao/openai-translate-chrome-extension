import { execFileSync } from "node:child_process";

const git = (...args) =>
  execFileSync("git", args, {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
const show = (commit, file) => {
  try {
    return git("show", `${commit}:${file}`);
  } catch {
    return "";
  }
};

const declaredIn = (commit) => {
  try {
    return git(
      "grep",
      "-h",
      "-E",
      "^(export )?const [A-Za-z_]\\w*",
      commit,
      "--",
      "src"
    );
  } catch {
    return "";
  }
};

// Formatting may add or drop numeric separators (8_000 vs 8000) without changing a value.
const withoutSeparators = (text) =>
  text.replaceAll(/\b\d+(?:_\d+)+\b/gu, (number) => number.replaceAll("_", ""));

const browserTimeouts = (commit) => {
  let files = [];
  try {
    files = git(
      "ls-tree",
      "-r",
      "--name-only",
      commit,
      "--",
      "e2e",
      "playwright.config.ts"
    )
      .split("\n")
      .filter((file) => file.endsWith(".ts"));
  } catch {
    return [];
  }
  return files.flatMap((file) =>
    [
      ...show(commit, file).matchAll(
        /^\s*(?<line>.*?(?:test\.setTimeout\(|test\.slow\(|\btimeout\s*:).*?),?$/gmu
      ),
    ].map(([, line]) => `${file}: ${withoutSeparators(line.trim())}`)
  );
};

const runnerSettings = (text) =>
  [
    ...text.matchAll(
      /^\s*(?<setting>(?:testTimeout|hookTimeout|maxWorkers)\s*:.*?),?$/gmu
    ),
  ].map(([, setting]) => [setting, withoutSeparators(setting)]);

const policies = [
  {
    what: "tuning value",
    file: "src/shared/tuning.ts",
    before: (commit) =>
      declaredIn(`${commit}^`).matchAll(/^(?:export )?const (?<name>\w+)/gmu),
    after: (commit) =>
      show(commit, "src/shared/tuning.ts").matchAll(
        /^export const (?<name>\w+)/gmu
      ),
  },
  {
    what: "caption failure kind",
    file: "src/shared/provider-error.ts",
    before: (commit) =>
      show(`${commit}^`, "src/shared/provider-error.ts").matchAll(
        /kind: ["'](?<kind>[\w-]+)["']/gu
      ),
    after: (commit) =>
      show(commit, "src/shared/provider-error.ts").matchAll(
        /kind: ["'](?<kind>[\w-]+)["']/gu
      ),
  },
  {
    what: "test runner setting",
    file: "vite.config.ts",
    before: (commit) => runnerSettings(show(`${commit}^`, "vite.config.ts")),
    after: (commit) => runnerSettings(show(commit, "vite.config.ts")),
  },
  {
    what: "end-to-end timeout",
    file: "e2e",
    before: (commit) =>
      browserTimeouts(`${commit}^`).map((where) => [where, where]),
    after: (commit) => browserTimeouts(commit).map((where) => [where, where]),
  },
];

const added = (commit) =>
  policies.flatMap(({ what, file, before, after }) => {
    const known = new Set([...before(commit)].map(([, item]) => item));
    return [...new Set([...after(commit)].map(([, item]) => item))]
      .filter((item) => !known.has(item))
      .map((item) => `${what} ${item} in ${file}`);
  });

const base = process.argv[2] ?? git("merge-base", "origin/main", "HEAD");
const head = process.argv[3] ?? "HEAD";
const commits = git("rev-list", "--no-merges", `${base}..${head}`)
  .split("\n")
  .filter(Boolean);
const conventional =
  /^(?:feat|fix|docs|chore|refactor|test|ci|perf|build|style|revert)(?:\([\w./-]+\))?!?: \S/u;
const evidence = /\.(?:png|jpe?g|gif|webp|mov|mp4)$/iu;
const allowedEvidence = /^(?:public|assets)\/|\/fixtures\//u;
const malformed = commits.flatMap((commit) => {
  const subject = git("log", "-1", "--format=%s", commit);
  const images = git(
    "diff-tree",
    "--no-commit-id",
    "--name-only",
    "--diff-filter=A",
    "-r",
    commit
  )
    .split("\n")
    .filter((file) => evidence.test(file) && !allowedEvidence.test(file));
  return [
    ...(conventional.test(subject)
      ? []
      : [
          `${commit.slice(0, 7)} "${subject}" is not a conventional commit title, e.g. "fix(web): …"`,
        ]),
    ...images.map(
      (file) =>
        `${commit.slice(0, 7)} adds ${file}; upload PR screenshots to GitHub instead of committing them`
    ),
  ];
});
const unasked = commits.flatMap((commit) => {
  const additions = added(commit);
  if (
    !additions.length ||
    /^Requested-by: .+/mu.test(git("log", "-1", "--format=%B", commit))
  ) {
    return [];
  }
  return [
    `${commit.slice(0, 7)} ${git("log", "-1", "--format=%s", commit)}: ${additions.join("; ")}`,
  ];
});
for (const line of malformed) {
  console.error(line);
}
if (unasked.length) {
  for (const line of unasked) {
    console.error(line);
  }
  console.error(
    'A new tuning value, failure kind, test runner setting or end-to-end timeout needs a "Requested-by: <who asked and where>" line in its commit message. If nobody asked for it, take it out and propose it instead.'
  );
  process.exit(1);
}
if (malformed.length) {
  process.exit(1);
}
console.log(
  `Policy check passed: ${commits.length} commits since ${base.slice(0, 7)}.`
);
