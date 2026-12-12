import { readFileSync } from 'node:fs';
import path from 'node:path';
import { ESLint } from 'eslint';
import ts from 'typescript';
import { beforeAll, expect, it } from 'vitest';
import { parseJson, required } from './fixtures/assert';

const rootDir = process.cwd();
const compilerOptions = ts.parseJsonConfigFileContent(
  parseJson(readFileSync(path.join(rootDir, 'tsconfig.json'), 'utf8')),
  ts.sys,
  rootDir,
).options;

const virtualFiles = new Map<string, { text: string; version: number }>();
const diskSnapshots = new Map<string, ts.IScriptSnapshot | undefined>();
const diskFileExists = new Map<string, boolean>();
let virtualVersion = 0;

function readDiskSnapshot(fileName: string): ts.IScriptSnapshot | undefined {
  const resolved = path.resolve(fileName);
  if (diskSnapshots.has(resolved)) return diskSnapshots.get(resolved);
  const content = ts.sys.readFile(resolved);
  const snapshot = content === undefined ? undefined : ts.ScriptSnapshot.fromString(content);
  diskSnapshots.set(resolved, snapshot);
  return snapshot;
}

function cachedFileExists(fileName: string): boolean {
  const resolved = path.resolve(fileName);
  const existing = diskFileExists.get(resolved);
  if (existing !== undefined) return existing;
  const result = ts.sys.fileExists(resolved);
  diskFileExists.set(resolved, result);
  return result;
}

const languageService = ts.createLanguageService(
  {
    getScriptFileNames: () => [...virtualFiles.keys()],
    getScriptVersion: (fileName) => String(virtualFiles.get(path.resolve(fileName))?.version ?? 0),
    getScriptSnapshot: (fileName) => {
      const virtual = virtualFiles.get(path.resolve(fileName));
      if (virtual) return ts.ScriptSnapshot.fromString(virtual.text);
      return readDiskSnapshot(fileName);
    },
    getCurrentDirectory: () => rootDir,
    getCompilationSettings: () => compilerOptions,
    getDefaultLibFileName: (options) => ts.getDefaultLibFilePath(options),
    fileExists: (fileName) =>
      virtualFiles.has(path.resolve(fileName)) || cachedFileExists(fileName),
    readFile: (fileName) => {
      const virtual = virtualFiles.get(path.resolve(fileName));
      if (virtual) return virtual.text;
      const snapshot = readDiskSnapshot(fileName);
      return snapshot?.getText(0, snapshot.getLength());
    },
    readDirectory: (root, extensions, excludes, includes, depth) =>
      ts.sys.readDirectory(root, extensions, excludes, includes, depth),
    directoryExists: (directoryName) => ts.sys.directoryExists(directoryName),
    getDirectories: (directoryName) => ts.sys.getDirectories(directoryName),
  },
  ts.createDocumentRegistry(),
);

const currentPrograms: ts.Program[] = [];

function programOverride(): ESLint.Options['overrideConfig'] {
  return [
    {
      files: ['**/*.{ts,tsx,mts,cts}'],
      languageOptions: {
        parserOptions: {
          projectService: false,
          programs: currentPrograms,
        },
      },
    },
  ];
}

const eslint = new ESLint({
  overrideConfig: programOverride(),
});

beforeAll(async () => {
  await eslint.calculateConfigForFile('src/core/probe.ts');
});

async function lintText(source: string, filePath: string, linter: ESLint = eslint) {
  const absolutePath = path.resolve(filePath);
  virtualFiles.clear();
  virtualFiles.set(absolutePath, { text: source, version: ++virtualVersion });
  currentPrograms.splice(
    0,
    currentPrograms.length,
    required(languageService.getProgram(), 'program'),
  );
  const [result] = await linter.lintText(source, { filePath });
  return result;
}

async function lintRule(
  cases: readonly (readonly [filePath: string, source: string, ruleId: string | null])[],
  fix?: readonly [filePath: string, source: string, message: string],
) {
  for (const [filePath, source, ruleId] of cases) {
    const result = await lintText(source, filePath);
    expect(
      result.messages.map(({ ruleId, messageId }) =>
        ruleId?.startsWith('local/') ? `${ruleId}/${messageId}` : ruleId,
      ),
      `${filePath}: ${source}`,
    ).toEqual(ruleId ? [ruleId] : []);
  }
  if (fix) {
    const result = await lintText(fix[1], fix[0]);
    expect(result.messages).toHaveLength(1);
    expect(result.messages[0].message).toContain(fix[2]);
  }
}

it('enforces local/provider-transport across fetch, XHR, sendBeacon, and computed globals', async () => {
  await lintRule(
    [
      [
        'src/shared/provider/probe.ts',
        'declare const url: string; void fetch(url, { method: "POST" });',
        'local/provider-transport/bypass',
      ],
      [
        'src/shared/provider/probe.ts',
        'declare const url: string; void globalThis.fetch(url, { method: "POST" });',
        'local/provider-transport/bypass',
      ],
      [
        'src/shared/provider/probe.ts',
        'declare const url: string; void globalThis["fetch"](url);',
        'local/provider-transport/bypass',
      ],
      [
        'src/shared/provider/probe.ts',
        'declare const url: string; const send = fetch; void send(url);',
        'local/provider-transport/bypass',
      ],
      [
        'src/extension/background.ts',
        'declare const url: string; void fetch(url, { method: "POST" });',
        'local/provider-transport/bypass',
      ],
      ['src/extension/queue.ts', 'new XMLHttpRequest();', 'local/provider-transport/bypass'],
      [
        'src/ui/App.tsx',
        'declare const url: string; declare const body: string; navigator.sendBeacon(url, body);',
        'local/provider-transport/bypass',
      ],
      [
        'src/shared/probe.ts',
        'declare const name: "isNaN"; void globalThis[name];',
        'local/provider-transport/computed',
      ],
      [
        'src/shared/provider/openai.ts',
        'import { providerFetch } from "./transport"; declare const url: string; declare const init: RequestInit; void providerFetch(url, init);',
        null,
      ],
      ['src/shared/provider/transport.ts', 'declare const url: string; void fetch(url);', null],
      ['src/platforms/youtube/captions.ts', 'declare const url: string; void fetch(url);', null],
    ],
    [
      'src/shared/provider/probe.ts',
      'declare const url: string; void fetch(url);',
      'retries also consume a send slot',
    ],
  );
});

it('enforces local/dependency-boundaries across core, shared, extension, platforms, and ui', async () => {
  await lintRule(
    [
      [
        'src/core/probe.ts',
        'import "../platforms/youtube/platform";',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/core/probe.ts',
        'import("../platforms/youtube/platform");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/core/probe.ts',
        'type P = import("../platforms/x/platform").Platform;',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/core/probe.ts',
        'export * from "../platforms/x/platform";',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/shared/probe.ts',
        'import("../core/platform");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/extension/probe.ts',
        'import("../core/overlay");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/platforms/third/probe.ts',
        'import "../youtube/captions";',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/platforms/third/probe.ts',
        'import("../x/captions");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/platforms/youtube/probe.ts',
        'import("../third/captions");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/platforms/third/probe.ts',
        'declare const require: (id: string) => unknown; require("../x/captions");',
        'local/dependency-boundaries/boundary',
      ],
      [
        'src/platforms/third/probe.ts',
        'import("../../shared/../ui/App");',
        'local/dependency-boundaries/boundary',
      ],
      ['src/ui/probe.tsx', 'import "../core/overlay";', 'local/dependency-boundaries/boundary'],
      ['src/main.tsx', 'import "./extension/background";', 'local/dependency-boundaries/boundary'],
      [
        'src/platforms/third/probe.ts',
        'import type { Platform } from "../../core/platform";',
        null,
      ],
      ['src/platforms/third/probe.ts', 'import("../../core/sentences");', null],
      ['src/platforms/third/probe.ts', 'import("./captions");', null],
      ['src/core/probe.ts', 'import("../shared/caption-translation");', null],
    ],
    ['src/core/probe.ts', 'import "../platforms/youtube/platform";', 'src/core/platform.ts'],
  );
});

it('restricts direct translate imports in caption queues while allowing background', async () => {
  await lintRule(
    [
      [
        'src/extension/queue.ts',
        'import { translate as bypass } from "../shared/api";',
        'no-restricted-imports',
      ],
      [
        'src/extension/queue.ts',
        'import { translate } from "../shared/api.ts";',
        'no-restricted-imports',
      ],
      [
        'src/extension/prefetch.ts',
        'import { translate } from "../shared/api";',
        'no-restricted-imports',
      ],
      ['src/extension/background.ts', 'import { translate } from "../shared/api";', null],
    ],
    [
      'src/extension/queue.ts',
      'import { translate } from "../shared/api";',
      'Caption queues must use translateCaptionBatch',
    ],
  );
});

it('enforces local/storage-writers on chrome.storage and localStorage', async () => {
  await lintRule(
    [
      [
        'src/shared/settings.ts',
        'const settings = {}; void chrome.storage.local.set({ settings });',
        'local/storage-writers/write',
      ],
      [
        'src/extension/background.ts',
        'const settings = {}; void chrome.storage.session.set({ settings });',
        'local/storage-writers/write',
      ],
      [
        'src/ui/App.tsx',
        'const settings = {}; localStorage.setItem("settings", JSON.stringify(settings));',
        'local/storage-writers/write',
      ],
    ],
    [
      'src/shared/settings.ts',
      'const settings = {}; void chrome.storage.local.set({ settings });',
      'saveSettings',
    ],
  );
});

it('enforces local/typed-outcomes on error strings and DOM status classes', async () => {
  await lintRule(
    [
      [
        'src/core/probe.ts',
        'declare const error: Error; declare function show(): void; if (error.message === "译文与原文相同。") show();',
        'local/typed-outcomes/compare',
      ],
      [
        'src/core/probe.ts',
        'declare const node: Element; declare function show(): void; const TIMEOUT = "接口调用超时"; if (node.textContent === TIMEOUT) show();',
        'local/typed-outcomes/compare',
      ],
      [
        'src/core/probe.ts',
        'declare const node: Element; declare function show(): void; if (node.classList.contains("timeout")) show();',
        'local/typed-outcomes/dom',
      ],
      [
        'src/core/probe.ts',
        'declare const failure: { kind: "timeout" }; declare function show(): void; switch (failure.kind) { case "timeout": show(); break; default: { const _exhaustive: never = failure.kind; void _exhaustive; } }',
        null,
      ],
    ],
    [
      'src/core/probe.ts',
      'declare const node: Element; declare function show(): void; if (node.classList.contains("timeout")) show();',
      'TranslationLine',
    ],
  );
});

it('enforces local/write-only-overlay and local/tuning-home', async () => {
  await lintRule(
    [
      [
        'src/core/overlay.ts',
        'export class SubtitleOverlay { line = ""; }',
        'local/write-only-overlay/state',
      ],
      [
        'src/core/overlay.ts',
        'export class SubtitleOverlay { get state() { return "ready"; } }',
        'local/write-only-overlay/state',
      ],
      [
        'src/core/overlay.ts',
        'export class SubtitleOverlay { current(): string { return ""; } }',
        'local/write-only-overlay/state',
      ],
      ['src/core/probe.ts', 'export const retryDelayMs = 15_000;', 'local/tuning-home/home'],
      ['src/shared/tuning.ts', 'export const retryDelayMs = 15_000;', null],
    ],
    [
      'src/core/overlay.ts',
      'export class SubtitleOverlay { line = ""; }',
      'SubtitleOverlay only renders',
    ],
  );
  const tuning = await lintText('export const retryDelayMs = 15_000;', 'src/core/probe.ts');
  expect(tuning.messages).toHaveLength(1);
  expect(tuning.messages[0].message).toContain('src/shared/tuning.ts');
});

it('enforces TypeScript best practices: no any, no casts, no non-null assertions, and no console', async () => {
  await lintRule([
    [
      'src/core/probe.ts',
      'export function read(x: any): unknown { return x; }',
      '@typescript-eslint/no-explicit-any',
    ],
    [
      'src/core/probe.ts',
      'export function parse(raw: string): string { const data = JSON.parse(raw); return String(data); }',
      '@typescript-eslint/no-unsafe-assignment',
    ],
    [
      'src/core/probe.ts',
      'export function parse(raw: string): unknown { const data: unknown = JSON.parse(raw); return data; }',
      null,
    ],
    [
      'src/core/probe.ts',
      'export function cast(x: unknown): string { return x as string; }',
      '@typescript-eslint/consistent-type-assertions',
    ],
    [
      'src/core/probe.ts',
      'export function cast(x: unknown): string { return <string>x; }',
      '@typescript-eslint/consistent-type-assertions',
    ],
    ['src/core/probe.ts', 'export const cfg = { mode: "dark" } as const;', null],
    ['src/core/probe.ts', 'export const cfg = { mode: "dark" } satisfies { mode: string };', null],
    [
      'src/core/probe.ts',
      'export function first(items: string[]): string { return items.at(0)!; }',
      '@typescript-eslint/no-non-null-assertion',
    ],
    ['src/core/probe.ts', 'console.log("debug");', 'no-console'],
    ['src/core/probe.ts', 'console.debug("debug");', 'no-console'],
    ['src/shared/trace.ts', 'console.debug("trace");', null],
    ['src/shared/trace.ts', 'console.log("trace");', 'no-console'],
  ]);
});

it('enforces exhaustive switches, type guards, branded types, discriminated unions, and boundary records', async () => {
  await lintRule([
    [
      'src/core/probe.ts',
      'type State = { kind: "a" } | { kind: "b" }; export function f(s: State): number { switch (s.kind) { case "a": return 1; case "b": return 2; } }',
      'local/exhaustive-switch/missingDefault',
    ],
    [
      'src/core/probe.ts',
      'type State = { kind: "a" } | { kind: "b" }; export function f(s: State): number { switch (s.kind) { case "a": return 1; case "b": return 2; default: return 0; } }',
      'local/exhaustive-switch/missingNever',
    ],
    [
      'src/core/probe.ts',
      'type State = { kind: "a" } | { kind: "b" }; export function f(s: State): number { switch (s.kind) { case "a": return 1; default: { const _exhaustive: never = s; return _exhaustive; } } }',
      '@typescript-eslint/switch-exhaustiveness-check',
    ],
    [
      'src/core/probe.ts',
      'type State = { kind: "a" } | { kind: "b" }; export function f(s: State): number { switch (s.kind) { case "a": return 1; case "b": return 2; default: { const _exhaustive: never = s; return _exhaustive; } } }',
      null,
    ],
    [
      'src/core/probe.ts',
      'export function checkText(x: unknown): x is string { return typeof x === "string"; }',
      'local/type-guards/naming',
    ],
    [
      'src/core/probe.ts',
      'export function isText(x: unknown): x is string { return true; }',
      'local/type-guards/trivial',
    ],
    [
      'src/core/probe.ts',
      'export function isText(x: unknown): x is string { return Math.random() > 0; }',
      'local/type-guards/unusedParam',
    ],
    [
      'src/core/probe.ts',
      'export function isText(x: unknown): x is string { return typeof x === "string"; }',
      null,
    ],
    [
      'src/core/probe.ts',
      'export const texts = (items: unknown[]) => items.filter((x): x is string => typeof x === "string");',
      null,
    ],
    [
      'src/core/probe.ts',
      'export type AgentId = string & { __brand: "AgentId" };',
      'local/branded-types/shape',
    ],
    [
      'src/core/probe.ts',
      'export type AgentId = string & { readonly _brand: "AgentId" };',
      'local/branded-types/shape',
    ],
    [
      'src/core/probe.ts',
      'export type AgentId = string & { readonly __brand: string };',
      'local/branded-types/shape',
    ],
    ['src/core/probe.ts', 'export type AgentId = string & { readonly __brand: "AgentId" };', null],
    [
      'src/core/probe.ts',
      'export type BadUnion = { a: number } | { b: string };',
      'local/discriminated-union/missing',
    ],
    [
      'src/core/probe.ts',
      'interface A { a: number } interface B { b: string } export type BadNamed = A | B;',
      'local/discriminated-union/missing',
    ],
    [
      'src/core/probe.ts',
      'interface A { kind: "a"; a: number } interface B { kind: "b"; b: string } export type GoodNamed = A | B;',
      null,
    ],
    [
      'src/core/probe.ts',
      'type Base = { id: string }; type A = Base & { a: string }; type B = Base & { b: number }; export type BadIntersection = A | B;',
      'local/discriminated-union/missing',
    ],
    [
      'src/core/probe.ts',
      'type A = { kind: "a"; a: number }; type B = { kind: "b"; b: string }; type AB = A | B; export type Result = AB | A;',
      null,
    ],
    [
      'tests/bridge.test.ts',
      'export type BadTestUnion = { a: number } | { b: string };',
      'local/discriminated-union/missing',
    ],
    [
      'src/core/probe.ts',
      'export type BadUnion = { kind: "a"; x: number } | { kind: "a"; y: string };',
      'local/discriminated-union/missing',
    ],
    [
      'src/core/probe.ts',
      'export type GoodUnion = { kind: "a"; x: number } | { kind: "b"; y: string };',
      null,
    ],
    [
      'src/core/probe.ts',
      'export function handle(payload: Record<string, unknown>): void { void payload; }',
      'local/no-untyped-record/untyped',
    ],
    [
      'e2e/provider.spec.ts',
      'export function handle(payload: Record<string, unknown>): void { void payload; }',
      'local/no-untyped-record/untyped',
    ],
    [
      'src/core/probe.ts',
      'export interface Bag { [key: string]: unknown; }',
      'local/no-untyped-record/untyped',
    ],
    [
      'src/core/probe.ts',
      'export type MappedBag = { [K in string]: unknown };',
      'local/no-untyped-record/untyped',
    ],
    [
      'src/core/probe.ts',
      'export function makeBag() { const bag: Record<string, unknown> = {}; return bag; }',
      'local/no-untyped-record/untyped',
    ],
    [
      'src/core/probe.ts',
      'export function parse(input: unknown): string { const local: Record<string, unknown> = {}; void local; return typeof input === "string" ? input : ""; }',
      null,
    ],
  ]);
});

it('checks dependency boundaries when ESLint runs from a subdirectory', async () => {
  const root = process.cwd();
  process.chdir('src');
  try {
    const result = await lintText(
      'import "../platforms/youtube/platform";',
      'core/probe.ts',
      new ESLint({ overrideConfig: programOverride() }),
    );
    expect(result.messages).toEqual([
      expect.objectContaining({ ruleId: 'local/dependency-boundaries' }),
    ]);
  } finally {
    process.chdir(root);
  }
});
