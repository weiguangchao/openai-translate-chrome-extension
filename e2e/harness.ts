import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cp,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { chromium, expect } from "@playwright/test";
import type { BrowserContext, Page, Route, TestInfo } from "@playwright/test";

import { MICROSOFT_ORIGIN } from "../src/shared/settings";
import type { Settings } from "../src/shared/settings";
import { TRACE_PREFIX } from "../src/shared/trace";
import type { TraceEvent } from "../src/shared/trace";
import { planSentenceCap, translationBatchLimit } from "../src/shared/tuning";
import {
  longCaption,
  longCaptionParts,
  longTranslations,
} from "../tests/fixtures/long-caption";

export type Platform = "youtube" | "x";
export const providerUrl =
  "https://www.youtube.com/__e2e_provider__/v1/chat/completions";
export const elsewhereUrl = "https://example.org/";
export const apiKey = "e2e-fake-key";
export const source = "The moon is bright tonight.";
export const translation = "今晚的月亮很明亮。";
export const nextSource = "We will meet at the station.";
export const nextTranslation = "我们将在车站见面。";
export const traditionalSource = "火車明天到達。";
export const traditionalTranslation = "火车明天到达。";
export const asrSource = "This is the automatic caption.";
export const asrTranslation = "这是自动字幕。";
export const japaneseSource = "今日はいい天気ですね。";
export const japaneseTranslation = "今天天气真好。";
export const koreanSource = "오늘은 날씨가 좋네요.";
export const koreanTranslation = "今天天气不错。";
export const thirdSource = "The ferry leaves at noon.";
export const thirdTranslation = "渡轮中午出发。";
export const gardenSource = "The garden is quiet.";
const translations: Record<string, string> = {
  [source]: translation,
  [translation]: translation,
  [nextSource]: nextTranslation,
  [traditionalSource]: traditionalTranslation,
  [asrSource]: asrTranslation,
  [japaneseSource]: japaneseTranslation,
  [koreanSource]: koreanTranslation,
  [thirdSource]: thirdTranslation,
  [gardenSource]: "花园很安静。",
};
export interface Frame {
  at: number;
  time: number;
  id: string;
  language: string;
  original: string;
  translation: string;
}
declare global {
  interface Window {
    fixture: {
      select: (language: string | null, kind?: string) => void;
      switchVideo: (id: string) => void;
      native: (text: string) => void;
    };
    subtitleFrames: Frame[];
  }
}
interface Input {
  id: number;
  text: string;
}
interface ProviderMessage {
  role: string;
  content: string;
}
interface ProviderRequestBody {
  model: string;
  stream: boolean;
  messages: ProviderMessage[];
  response_format?: unknown;
}
interface Post {
  inputs: Input[];
  body: ProviderRequestBody;
  worker: string;
  released: boolean;
  status: number;
  route: Route;
}
interface Cue {
  start: number;
  end: number;
  text: string;
}
interface Options {
  microsoftHost?: boolean;
  long?: boolean;
  dense?: boolean;
  hold?: boolean;
  holdTimeline?: boolean;
}

const denseCueSeconds = 4;

export const createDeferred = () => {
  let resolveDeferred!: () => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred gate for test synchronization
  const promise = new Promise<void>((resolve) => {
    resolveDeferred = resolve;
  });
  return { promise, resolve: resolveDeferred };
};

const fulfillVideo = async (route: Route, rangeHeader: string | undefined) => {
  const body = await readFile("e2e/fixtures/player.webm");
  const range = /^bytes=(?<from>\d+)-(?<to>\d*)$/u.exec(rangeHeader ?? "");
  const headers = { "accept-ranges": "bytes" };
  if (!range) {
    await route.fulfill({ body, contentType: "video/webm", headers });
    return;
  }
  const from = Number(range[1]);
  const to = range[2] ? Number(range[2]) : body.length - 1;
  await route.fulfill({
    status: 206,
    body: body.subarray(from, to + 1),
    contentType: "video/webm",
    headers: {
      ...headers,
      "content-range": `bytes ${from}-${to}/${body.length}`,
    },
  });
};

const stamp = (seconds: number) =>
  `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000`;

const webvtt = (cues: Cue[]): string =>
  `WEBVTT\n\n${cues.map((c) => `${stamp(c.start)} --> ${stamp(c.end)}\n${c.text}\n`).join("\n")}`;

export const denseCue = (index: number) => {
  const start = index * denseCueSeconds;
  return {
    start,
    end: start + denseCueSeconds,
    text: `Sentence ${index + 1}.`,
    translation: `译文 ${index + 1}`,
  };
};

export const required = <T>(
  value: T | null | undefined,
  label = "value"
): T => {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be present`);
  }
  return value;
};

const parseTraceEvent = (raw: string): TraceEvent => {
  const parsed: unknown = JSON.parse(raw);
  if (parsed === null || typeof parsed !== "object") {
    throw new Error("Invalid trace event");
  }
  const event: TraceEvent = {};
  const entries: [string, unknown][] = Object.entries(parsed);
  for (const [key, value] of entries) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean" ||
      value === null
    ) {
      event[key] = value;
    }
  }
  return event;
};

const readProviderBody = (
  raw: unknown
): {
  body: ProviderRequestBody;
  content: string;
} => {
  if (
    raw === null ||
    typeof raw !== "object" ||
    !("model" in raw) ||
    typeof raw.model !== "string" ||
    !("stream" in raw) ||
    typeof raw.stream !== "boolean" ||
    !("messages" in raw) ||
    !Array.isArray(raw.messages)
  ) {
    throw new Error("Invalid provider request body");
  }
  const rawMessages: readonly unknown[] = raw.messages;
  const messages: ProviderMessage[] = rawMessages.map((item) => {
    if (
      item === null ||
      typeof item !== "object" ||
      !("role" in item) ||
      typeof item.role !== "string" ||
      !("content" in item) ||
      typeof item.content !== "string"
    ) {
      throw new Error("Invalid provider message");
    }
    return { role: item.role, content: item.content };
  });
  const userMessage = messages.find((item) => item.role === "user");
  if (!userMessage) {
    throw new Error("Missing user prompt content");
  }
  const body: ProviderRequestBody = {
    model: raw.model,
    stream: raw.stream,
    messages,
    ...("response_format" in raw
      ? { response_format: raw.response_format }
      : {}),
  };
  return { body, content: userMessage.content };
};

export class Player {
  readonly context: BrowserContext;
  readonly platform: Platform;
  readonly options: Options;
  private activePage: Page | undefined;
  settingsPage!: Page;
  extensionId = "";
  posts: Post[] = [];
  requests: { url: string; method: string; worker: string | null }[] = [];
  unexpected: string[] = [];
  errors: string[] = [];
  trace: TraceEvent[] = [];
  failed: { url: string; error: string | null }[] = [];
  hold: boolean;
  private readonly timelineGate:
    | { promise: Promise<void>; resolve: () => void }
    | undefined;
  private readonly timeline: Promise<void>;
  constructor(context: BrowserContext, platform: Platform, options: Options) {
    this.context = context;
    this.platform = platform;
    this.options = options;
    this.hold = options.hold ?? false;
    if (options.holdTimeline === true) {
      this.timelineGate = createDeferred();
      this.timeline = this.timelineGate.promise;
    } else {
      this.timeline = Promise.resolve();
    }
  }
  get page(): Page {
    return required(this.activePage, "player page");
  }
  get hasOpenPage(): boolean {
    return this.activePage !== undefined && !this.activePage.isClosed();
  }
  video() {
    return this.activePage?.video();
  }
  releaseTimeline() {
    this.timelineGate?.resolve();
  }
  get origin() {
    return {
      youtube: "https://www.youtube.com",
      x: "https://x.com",
    }[this.platform];
  }
  get url() {
    return this.urlFor("first");
  }
  urlFor(id: string) {
    return {
      youtube: `${this.origin}/watch?v=${id}`,
      x: `${this.origin}/e2e/status/${id}`,
    }[this.platform];
  }
  get overlay() {
    return this.page.locator("[data-subline-overlay]");
  }
  get original() {
    return this.overlay.locator(".original");
  }
  get translated() {
    return this.overlay.locator(".translation");
  }
  get downloads() {
    return this.requests.filter((r) => /timedtext|\.m3u8|\.vtt/u.test(r.url));
  }
  async setup() {
    const worker =
      this.context.serviceWorkers()[0] ??
      (await this.context.waitForEvent("serviceworker"));
    this.extensionId = new URL(worker.url()).host;
    expect(worker.url()).toBe(
      `chrome-extension://${this.extensionId}/background.js`
    );
    this.context.on("weberror", (error) =>
      this.errors.push(error.error().message)
    );
    this.context.on("console", (message) => {
      const text = message.text();
      if (text.startsWith(TRACE_PREFIX)) {
        this.trace.push(parseTraceEvent(text.slice(TRACE_PREFIX.length)));
      }
    });
    this.context.on("requestfailed", (request) =>
      this.failed.push({
        url: request.url(),
        error: request.failure()?.errorText ?? null,
      })
    );
    await this.context.route("**/*", async (route) => {
      await this.route(route);
    });
    this.settingsPage = await this.context.newPage();
    await this.settingsPage.goto(
      `chrome-extension://${this.extensionId}/popup.html`
    );
    await this.settings({
      enabled: true,
      youtube: true,
      x: true,
      provider: "openai",
      baseUrl: providerUrl.replace("/chat/completions", ""),
      apiKey,
      model: "e2e-fixed-model",
      providerConsent: new URL(providerUrl).origin,
      targetLanguage: "zh-CN",
    });
    this.activePage = await this.context.newPage();
    await this.page.goto(this.url);
    await expect
      .poll(
        async () =>
          await this.page
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.seekable.length && v.duration)
      )
      .toBe(90);
  }
  async settings(patch: Partial<Settings>) {
    await this.settingsPage.evaluate(async (nextPatch) => {
      const key = "subline.settings.v1";
      const stored: Record<string, unknown> =
        await chrome.storage.local.get(key);
      const current = stored[key];
      const base =
        current !== null && typeof current === "object" ? current : {};
      await chrome.storage.local.set({ [key]: { ...base, ...nextPatch } });
    }, patch);
    const publicPatch = Object.fromEntries(
      Object.entries(patch).filter(
        ([key]) =>
          !["apiKey", "baseUrl", "model", "providerConsent"].includes(key)
      )
    );
    await expect
      .poll(
        async () =>
          await this.settingsPage.evaluate(async () => {
            const reply = await chrome.runtime.sendMessage<
              { type: "settings" },
              { ok: boolean; data?: unknown } | undefined
            >({ type: "settings" });
            return reply?.data;
          })
      )
      .toMatchObject({ ...publicPatch, configured: true });
  }
  async play() {
    await this.page
      .getByRole("button", { name: "Play fixture", exact: true })
      .click();
  }
  async pause() {
    await this.page.locator("video").evaluate((v: HTMLVideoElement) => {
      v.pause();
    });
  }
  async seek(time: number) {
    await this.page
      .locator("video")
      .evaluate((v: HTMLVideoElement, nextTime) => {
        v.currentTime = nextTime;
      }, time);
    await expect
      .poll(
        async () =>
          await this.page
            .locator("video")
            .evaluate((v: HTMLVideoElement) => v.seeking)
      )
      .toBe(false);
  }
  async frames() {
    return await this.page.evaluate(() => window.subtitleFrames);
  }
  async watchWorker() {
    const session = await this.context.newCDPSession(this.page);
    const script = `chrome-extension://${this.extensionId}/background.js`;
    const history: { at: number; versionId: string; runningStatus: string }[] =
      [];
    let current: { versionId: string; runningStatus: string } | undefined;
    session.on("ServiceWorker.workerVersionUpdated", (event) => {
      for (const v of event.versions) {
        if (v.scriptURL !== script) {
          continue;
        }
        current = v;
        const last = history.at(-1);
        if (
          last?.versionId !== v.versionId ||
          last.runningStatus !== v.runningStatus
        ) {
          history.push({
            at: Date.now(),
            versionId: v.versionId,
            runningStatus: v.runningStatus,
          });
        }
      }
    });
    await session.send("ServiceWorker.enable");
    await expect.poll(() => current?.runningStatus).toBe("running");
    return {
      history,
      status: () => current?.runningStatus,
      stop: async () =>
        await session.send("ServiceWorker.stopWorker", {
          versionId: required(current, "service worker version").versionId,
        }),
      detach: async () => {
        await session.detach();
      },
    };
  }
  async pair(original: string, translated: string) {
    await expect(this.original).toHaveText(original);
    await expect(this.translated).toHaveText(translated);
    await expect(this.original).toBeVisible();
    await expect(this.translated).toBeVisible();
    await expect(this.overlay).toHaveCount(1);
  }
  async release(index: number) {
    const post = this.posts[index];
    expect(post.released).toBe(false);
    post.released = true;
    const results = post.inputs.map(({ id, text }) => {
      const part = longCaptionParts.indexOf(text);
      if (part !== -1) {
        return { id, translation: longTranslations[part] };
      }
      const sentence = /^Sentence (?<number>\d+)\.$/u.exec(text);
      if (sentence) {
        return {
          id,
          translation: denseCue(Number(sentence[1]) - 1).translation,
        };
      }
      expect(translations[text], `Known Provider input: ${text}`).toBeTruthy();
      return { id, translation: translations[text] };
    });
    const content = results
      .map(({ id, translation: translated }) => `[[p${id}]]\n${translated}`)
      .join("\n");
    await post.route.fulfill({ json: { choices: [{ message: { content } }] } });
  }
  private cues(id: string, language: string, kind: string): Cue[] {
    if (language === "zh-CN") {
      return [{ start: 0, end: 90, text: translation }];
    }
    if (language === "ja") {
      return [{ start: 0, end: 90, text: japaneseSource }];
    }
    if (language === "ko") {
      return [{ start: 0, end: 90, text: koreanSource }];
    }
    if (language === "zh-TW") {
      return [{ start: 0, end: 90, text: traditionalSource }];
    }
    if (kind === "asr") {
      return [{ start: 0, end: 90, text: asrSource }];
    }
    if (id === "second") {
      return [{ start: 0, end: 90, text: nextSource }];
    }
    if (id === "third") {
      return [{ start: 0, end: 90, text: thirdSource }];
    }
    if (this.options.long === true) {
      return [{ start: 36, end: 45, text: longCaption }];
    }
    if (this.options.dense === true) {
      return Array.from(
        { length: planSentenceCap + translationBatchLimit },
        (_, index) => {
          const cue = denseCue(index);
          return { start: cue.start, end: cue.end, text: cue.text };
        }
      );
    }
    return [
      { start: 0, end: 20, text: source },
      { start: 30, end: 50, text: nextSource },
      { start: 65, end: 90, text: gardenSource },
    ];
  }
  private async tryFulfillNavigation(route: Route, url: URL) {
    if (!route.request().isNavigationRequest()) {
      return false;
    }
    if (
      ["first", "second", "third"].some((id) => url.href === this.urlFor(id))
    ) {
      await route.fulfill({
        path: path.resolve("e2e/fixtures/player.html"),
        contentType: "text/html",
      });
      return true;
    }
    if (url.href === elsewhereUrl) {
      await route.fulfill({
        body: "<!doctype html><title>Elsewhere</title>",
        contentType: "text/html",
      });
      return true;
    }
    return false;
  }
  private async fulfillTimedtext(route: Route, url: URL) {
    const cues = this.cues(
      required(url.searchParams.get("v"), "timedtext v"),
      required(url.searchParams.get("lang"), "timedtext lang"),
      required(url.searchParams.get("kind"), "timedtext kind")
    );
    await route.fulfill({
      json: {
        events: cues.map((c) => ({
          tStartMs: c.start * 1000,
          dDurationMs: (c.end - c.start) * 1000,
          segs: [{ utf8: c.text }],
        })),
      },
    });
  }
  private async fulfillHls(route: Route, hls: RegExpExecArray) {
    const [, id, folder, file, extension] = hls;
    const cues = this.cues(
      id,
      file.replace("-asr", ""),
      file.endsWith("-asr") ? "asr" : "authored"
    );
    const headers = { "access-control-allow-origin": "*" };
    if (folder === "pl/s0" && extension === "m3u8") {
      await this.timeline;
      await route.fulfill({
        contentType: "application/x-mpegURL",
        headers,
        body: `#EXTM3U\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-TARGETDURATION:90\n#EXTINF:90.000,\n/e2e/${id}/subs/${file}.vtt\n#EXT-X-ENDLIST\n`,
      });
      return true;
    }
    if (folder === "subs" && extension === "vtt") {
      await route.fulfill({
        contentType: "text/vtt",
        headers,
        body: webvtt(cues),
      });
      return true;
    }
    return false;
  }
  private async fulfillProvider(route: Route, worker: string) {
    const request = route.request();
    const { body, content } = readProviderBody(request.postDataJSON());
    const inputs = [
      ...content.matchAll(
        /^\[\[p(?<id>\d+)\]\]\n(?<text>[\s\S]*?)(?=^\[\[(?:p\d+|source_end)\]\]$)/gmu
      ),
    ].map((match) => ({ id: Number(match[1]), text: match[2].trim() }));
    const key = request.headers().authorization?.replace(/^Bearer /u, "");
    const post: Post = {
      inputs,
      body,
      worker,
      route,
      released: false,
      status: 200,
    };
    this.posts.push(post);
    if (key !== apiKey) {
      post.status = 401;
      post.released = true;
      await route.fulfill({
        status: 401,
        json: { error: { message: `Incorrect API key provided: ${key}` } },
      });
      return;
    }
    if (!this.hold) {
      await this.release(this.posts.length - 1);
    }
  }
  private async route(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    if (
      url.origin === `chrome-extension://${this.extensionId}` ||
      url.href.startsWith(`chrome-extension://${this.extensionId}/`)
    ) {
      await route.continue();
      return;
    }
    const worker = request.serviceWorker()?.url() ?? null;
    this.requests.push({ url: url.href, method: request.method(), worker });
    if (await this.tryFulfillNavigation(route, url)) {
      return;
    }
    if (url.origin === this.origin && url.pathname === "/e2e/player.webm") {
      await fulfillVideo(route, request.headers().range);
      return;
    }
    if (
      this.platform === "youtube" &&
      url.origin === this.origin &&
      url.pathname === "/api/timedtext" &&
      url.searchParams.get("fmt") === "json3"
    ) {
      await this.fulfillTimedtext(route, url);
      return;
    }
    const hls =
      /^\/e2e\/(?<id>first|second|third)\/(?<folder>pl\/s0|subs)\/(?<file>en|en-asr|zh-TW|zh-CN|ja-asr|ko-asr)\.(?<ext>m3u8|vtt)$/u.exec(
        url.pathname
      );
    if (
      this.platform === "x" &&
      url.origin === "https://video.twimg.com" &&
      hls &&
      (await this.fulfillHls(route, hls))
    ) {
      return;
    }
    if (
      url.href === providerUrl &&
      request.method() === "POST" &&
      worker === `chrome-extension://${this.extensionId}/background.js`
    ) {
      await this.fulfillProvider(route, worker);
      return;
    }
    this.unexpected.push(`${request.method()} ${url.href}`);
    await route.abort("blockedbyclient");
  }
}

const prepareExtensionPath = async (profile: string, options: Options) => {
  let extensionPath = path.resolve(
    process.env.SUBLINE_EXTENSION_PATH ?? "dist/prod"
  );
  expect(
    JSON.parse(
      await readFile(path.join(extensionPath, "manifest.json"), "utf-8")
    )
  ).toEqual(JSON.parse(await readFile("public/manifest.json", "utf-8")));
  if (options.microsoftHost === true) {
    const fixturePath = path.join(profile, "fixture-extension");
    await cp(extensionPath, fixturePath, { recursive: true });
    extensionPath = fixturePath;
    const manifest: unknown = JSON.parse(
      await readFile(path.join(extensionPath, "manifest.json"), "utf-8")
    );
    if (
      manifest === null ||
      typeof manifest !== "object" ||
      !("host_permissions" in manifest) ||
      !Array.isArray(manifest.host_permissions)
    ) {
      throw new Error("Invalid extension manifest");
    }
    manifest.host_permissions.push(`${MICROSOFT_ORIGIN}/*`);
    await writeFile(
      path.join(extensionPath, "manifest.json"),
      JSON.stringify(manifest)
    );
  }
  return extensionPath;
};

const hashExtensionDir = async (extensionPath: string) => {
  const entries = await readdir(extensionPath, {
    recursive: true,
    withFileTypes: true,
  });
  const files = entries
    .filter((e) => e.isFile())
    .map((e) => path.join(e.parentPath, e.name))
    // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig targets ES2022 lib without Array#toSorted
    .sort();
  const digest = createHash("sha256");
  for (const file of files) {
    digest.update(path.relative(extensionPath, file));
    // oxlint-disable-next-line no-await-in-loop -- deterministic sequential file hashing
    digest.update(await readFile(file));
  }
  return digest.digest("hex");
};

const readPlaywrightVersion = async () => {
  const playwrightPkg: unknown = JSON.parse(
    await readFile("node_modules/@playwright/test/package.json", "utf-8")
  );
  return playwrightPkg !== null &&
    typeof playwrightPkg === "object" &&
    "version" in playwrightPkg &&
    typeof playwrightPkg.version === "string"
    ? playwrightPkg.version
    : "";
};

const attachPlayerArtifacts = async (
  player: Player,
  info: TestInfo,
  attach: (name: string, value: unknown) => Promise<void>,
  succeeded: boolean
) => {
  await attach("scheduler.json", player.trace);
  await attach("network.json", {
    requests: player.requests,
    posts: player.posts.map(({ route: _route, ...post }) => post),
    unexpected: player.unexpected,
    errors: player.errors,
    failed: player.failed,
  });
  if (player.hasOpenPage) {
    await attach("subtitles.json", await player.frames());
    await attach(
      "media.json",
      await player.page.locator("video").evaluate((v: HTMLVideoElement) => ({
        time: v.currentTime,
        paused: v.paused,
        ready: v.readyState,
        seeking: v.seeking,
        error: v.error?.message,
      }))
    );
    if (!succeeded) {
      await info.attach("failure.png", {
        body: await player.page.screenshot(),
        contentType: "image/png",
      });
    }
  }
};

export const withPlayer = async (
  platform: Platform,
  info: TestInfo,
  run: (player: Player) => Promise<void>,
  options: Options = {}
) => {
  const profile = await mkdtemp(path.join(tmpdir(), "subline-e2e-"));
  let context: BrowserContext | undefined;
  let player: Player | undefined;
  let succeeded = false;
  const attach = async (name: string, value: unknown) => {
    await info.attach(name, {
      body: JSON.stringify(value, null, 2),
      contentType: "application/json",
    });
  };
  try {
    const extensionPath = await prepareExtensionPath(profile, options);
    const buildSha256 = await hashExtensionDir(extensionPath);
    context = await chromium.launchPersistentContext(profile, {
      channel: "chromium",
      headless: (process.env.E2E_HEADED ?? "") === "",
      viewport: { width: 1280, height: 800 },
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
      ],
    });
    await context.tracing.start({
      screenshots: true,
      snapshots: true,
      sources: true,
    });
    const extensions = await context.newPage();
    await extensions.goto("chrome://extensions");
    await extensions.locator("#devMode").click();
    await expect(extensions.locator("#devMode")).toHaveAttribute(
      "aria-pressed",
      "true"
    );
    await extensions.close();
    player = new Player(context, platform, options);
    await player.setup();
    const playwrightVersion = await readPlaywrightVersion();
    await attach("build.json", {
      sha: execFileSync("git", ["rev-parse", "HEAD"], {
        encoding: "utf-8",
      }).trim(),
      node: process.version,
      playwright: playwrightVersion,
      browser: context.browser()?.version(),
      extensionId: player.extensionId,
      buildSha256,
      fixtureMicrosoftHost: Boolean(options.microsoftHost),
    });
    await run(player);
    expect(
      player.unexpected,
      "Every HTTP request must have an explicit fixture"
    ).toEqual([]);
    expect(player.errors, "No uncaught browser or extension errors").toEqual(
      []
    );
    succeeded = true;
  } finally {
    try {
      if (player) {
        await attachPlayerArtifacts(player, info, attach, succeeded);
      }
      if (context) {
        if (succeeded) {
          await context.tracing.stop();
        } else {
          const trace = info.outputPath("trace.zip");
          await context.tracing.stop({ path: trace });
          await info.attach("trace", {
            path: trace,
            contentType: "application/zip",
          });
        }
      }
    } finally {
      try {
        await context?.close();
        const video = player?.video();
        if (video) {
          await info.attach("playback.webm", {
            path: await video.path(),
            contentType: "video/webm",
          });
        }
      } finally {
        await rm(profile, { recursive: true, force: true });
      }
    }
  }
};

export const expectNativeHidden = async (p: Player, hidden: boolean) => {
  if (p.platform === "x") {
    const video = expect(p.page.locator("video"));
    await (hidden ? video : video.not).toHaveClass(/subline-native/u);
    return;
  }
  await expect(p.page.locator("#native")).toHaveCSS(
    "opacity",
    hidden ? "0" : "1"
  );
  if (!hidden) {
    await expect(p.page.locator("#native")).toBeVisible();
  }
};

export const settledTranslations = async (p: Player) => {
  const frames = await p.frames();
  return [...new Set(frames.map((f) => f.translation))].filter(
    (t) => t !== "" && t !== "Translating"
  );
};

const openingInputs = [
  [{ id: 0, text: source }],
  [{ id: 0, text: nextSource }],
];

export const expectOpeningPosts = async (p: Player) => {
  await expect
    .poll(() => p.posts.map((post) => post.inputs))
    .toEqual(openingInputs);
};

export const expectStored = async (p: Player, text: string) => {
  await expect
    .poll(
      async () =>
        await p.settingsPage.evaluate(async (caption) => {
          const stored = await chrome.storage.session.get(null);
          return Object.keys(stored).some((key) => key.includes(caption));
        }, text)
    )
    .toBe(true);
};

export const preloadNext = async (p: Player) => {
  await p.seek(24);
  await expectStored(p, nextSource);
};
