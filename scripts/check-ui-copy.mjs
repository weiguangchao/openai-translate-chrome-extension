import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import ts from "typescript";

const chinese = /[㐀-鿿]/u;

const copyIn = (file, source) => {
  const found = new Set();
  const visit = (node) => {
    let text = "";
    if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      ({ text } = node);
    } else if (ts.isJsxText(node)) {
      text = node.text.replaceAll(/\s+/gu, " ");
    }
    if (chinese.test(text)) {
      found.add(text.trim());
    }
    ts.forEachChild(node, visit);
  };
  visit(
    ts.createSourceFile(
      file,
      source,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TSX
    )
  );
  return found;
};

const root = process.argv[2] ?? "src/ui";
const owners = new Map();
for (const file of await readdir(root, { recursive: true })) {
  if (!/\.tsx?$/u.test(file) || file === "copy.ts") {
    continue;
  }
  const where = path.join(root, file);
  // oxlint-disable-next-line no-await-in-loop -- sequential UI file reads
  const source = await readFile(where, "utf-8");
  for (const text of copyIn(where, source)) {
    owners.set(text, [...(owners.get(text) ?? []), where]);
  }
}
const repeated = [...owners].filter(([, files]) => files.length > 1);
if (repeated.length) {
  for (const [text, files] of repeated) {
    console.error(`"${text}" appears in ${files.join(", ")}`);
  }
  console.error(
    "Text shown on more than one page belongs in src/ui/copy.ts, so a change reaches every page."
  );
  process.exit(1);
}
console.log(
  `UI copy check passed: ${owners.size} strings, none repeated across files.`
);
