import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TranslationStore } from "../src/extension/translation-store";
import { required } from "./fixtures/assert";
import { sessionStorage } from "./fixtures/extension-storage";

const flush = async () => await vi.advanceTimersByTimeAsync(0);
const prefix = "subline.translation.v3:";
const preview = "subline.translation.preview:";
const previewKeys = "subline.translation.preview.keys";
const order = "subline.translation.order:";
const entry = (
  key: string,
  translation = key,
  provider: "microsoft" | "openai" = "microsoft",
  temporary = false
) => ({ key, translation, provider, temporary });

describe(TranslationStore, () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("writes eight arrived translations together and publishes them only after storage finishes", async () => {
    const session = sessionStorage(new Map([[`${order}microsoft`, []]]));
    vi.stubGlobal("chrome", { storage: { session } });
    const write = required(
      session.set.getMockImplementation(),
      "session.set implementation"
    );
    let finish!: () => void;
    // oxlint-disable-next-line promise/avoid-new -- deferred gate promise resolved by test
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    session.set.mockImplementation(async (values) => {
      await gate;
      await write(values);
    });
    const store = new TranslationStore();
    let completed = 0;
    const saves = Array.from({ length: 8 }, async (_, index) => {
      await store.save(entry(String(index)));
      completed += 1;
    });
    let readCompleted = false;
    const read = store.get([{ key: "7" }]).then((values) => {
      readCompleted = true;
      return values;
    });
    await flush();
    expect({
      completed,
      readCompleted,
      getCalls: session.get.mock.calls.length,
      setCalls: session.set.mock.calls.length,
      writtenKeys: Object.keys(session.set.mock.calls[0][0]).length,
    }).toStrictEqual({
      completed: 0,
      readCompleted: false,
      getCalls: 1,
      setCalls: 1,
      writtenKeys: 9,
    });
    finish();
    await Promise.all(saves);
    expect({
      read: await read,
      completed,
    }).toStrictEqual({
      read: [{ translation: "7", primary: false }],
      completed: 8,
    });
    await store.save(entry("single"));
    expect(session.set).toHaveBeenCalledTimes(2);
    await expect(
      new TranslationStore().get([{ key: "single" }])
    ).resolves.toStrictEqual([{ translation: "single", primary: false }]);
  });

  it("keeps the last value and each provider capacity without resurrecting evicted batch members", async () => {
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const store = new TranslationStore(2);
    await Promise.all([
      store.save(entry("a")),
      store.save(entry("b")),
      store.save(entry("c")),
      store.save(entry("b", "latest")),
      store.save(entry("o", "openai", "openai")),
    ]);
    await expect(
      store.get(["a", "b", "c", "o"].map((key) => ({ key })))
    ).resolves.toStrictEqual([
      null,
      { translation: "latest", primary: false },
      { translation: "c", primary: false },
      { translation: "openai", primary: false },
    ]);
    expect(session.stored.get(`${order}microsoft`)).toStrictEqual(["c", "b"]);
    expect(session.stored.get(`${order}openai`)).toStrictEqual(["o"]);
    expect(session.stored.has(`${prefix}a`)).toBeFalsy();
  });

  it("does not move a preview save across a window cleanup", async () => {
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const store = new TranslationStore();
    await Promise.all([
      store.save(entry("old", "old", "microsoft", true)),
      store.retainPreview(new Set()),
      store.save(entry("new", "new", "microsoft", true)),
      store.save(entry("permanent")),
    ]);
    expect(session.stored.has(`${preview}old`)).toBeFalsy();
    expect(session.stored.get(`${preview}new`)).toBe("new");
    expect(session.stored.get(previewKeys)).toStrictEqual(["new"]);
    expect(session.stored.get(`${prefix}permanent`)).toBe("permanent");
  });

  it("keeps saving and reading after a grouped write fails", async () => {
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    session.set.mockRejectedValueOnce(new Error("Session storage unavailable"));
    const store = new TranslationStore();
    await Promise.all([store.save(entry("a")), store.save(entry("b"))]);
    await store.save(entry("c"));
    await expect(store.get([{ key: "c" }])).resolves.toStrictEqual([
      { translation: "c", primary: false },
    ]);
  });

  it("distinguishes primary OpenAI cache hits from stored or preview fallback hits", async () => {
    const session = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session } });
    const store = new TranslationStore();
    await Promise.all([
      store.save(entry("openai-a", "OpenAI A", "openai", false)),
      store.save(entry("ms-a", "MS A", "microsoft", true)),
      store.save(entry("ms-b", "MS B", "microsoft", true)),
    ]);
    await expect(
      store.get([
        { key: "ms-a", primary: "openai-a" },
        { key: "ms-b", primary: "openai-b" },
      ])
    ).resolves.toStrictEqual([
      { translation: "OpenAI A", primary: true },
      { translation: "MS B", primary: false },
    ]);
  });
});
