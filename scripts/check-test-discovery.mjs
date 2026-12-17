import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { domTestProjects } from "./test-projects.ts";

await mkdir(".artifacts", { recursive: true });
const experiment = await mkdtemp(".artifacts/discovery-");
try {
  await writeFile(
    path.join(experiment, "outside.test.ts"),
    'throw new Error("Not a formal test");\n'
  );
  const testEntries = await readdir("tests", { recursive: true });
  const formal = testEntries
    .filter((file) => /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file))
    .map((file) => path.join("tests", file).split(path.sep).join("/"))
    .toSorted();
  assert.ok(formal.length, "No formal tests found in tests/");
  const projects = new Map();
  for (const project of domTestProjects) {
    for (const file of project.include) {
      assert.ok(
        formal.includes(file),
        `Configured test does not exist: ${file}`
      );
      assert.ok(
        !projects.has(file),
        `Test assigned to more than one environment: ${file}`
      );
      projects.set(file, project.name);
    }
  }
  const collected = JSON.parse(
    execFileSync(
      process.execPath,
      ["node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json"],
      {
        encoding: "utf-8",
      }
    )
  ).map(({ file, projectName }) => ({
    file: path.relative(process.cwd(), file).split(path.sep).join("/"),
    projectName,
  }));
  const tsconfig = JSON.parse(await readFile("tsconfig.json", "utf-8"));
  assert.ok(
    Array.isArray(tsconfig.include) && tsconfig.include.includes("tests"),
    "tsconfig.json must include tests so tsc --noEmit type-checks every formal test"
  );
  assert.deepEqual(
    collected.map(({ file }) => file).toSorted(),
    formal,
    "Vitest must collect every formal test exactly once, and no experiment or E2E files"
  );
  for (const { file, projectName } of collected) {
    assert.equal(
      projectName,
      projects.get(file) ?? "node",
      `Wrong test environment: ${file}`
    );
  }
  console.log(
    `Test discovery passed: ${formal.length} files, each in exactly one project; experiments excluded.`
  );
  const banned =
    /from \+ [45]\b|batches of (?:four|five)|(?:fifteen|sixteen) sentences|three (?:full|anchor|opening) batches|(?:four|five) whole sentences|prefetches four batches|larger than four cues|block of (?:four|five)/u;
  const hits = [];
  for (const dir of ["tests", "e2e"]) {
    // oxlint-disable-next-line no-await-in-loop -- sequential directory traversal
    const entries = await readdir(dir, { recursive: true });
    for (const file of entries) {
      const rel = path.join(dir, file).split(path.sep).join("/");
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/u.test(rel)) {
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- sequential source file reads
      const content = await readFile(rel, "utf-8");
      const lines = content.split("\n");
      for (const [index, line] of lines.entries()) {
        if (banned.test(line)) {
          hits.push(`${rel}:${index + 1}: ${line.trim()}`);
        }
      }
    }
  }
  assert.deepEqual(
    hits,
    [],
    "Batch sizes in tests must come from the shared constants"
  );
} finally {
  await rm(experiment, { recursive: true, force: true });
}
