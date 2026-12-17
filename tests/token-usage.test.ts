import { afterEach, describe, expect, it, vi } from "vitest";

import {
  TOKEN_USAGE_KEY,
  addTokenUsage,
  formatExactTokens,
  formatTokenCount,
  loadTokenUsage,
  readProviderUsage,
  tokenTotal,
  watchTokenUsage,
} from "../src/shared/token-usage";
import type { TokenUsage } from "../src/shared/token-usage";

const memoryStorage = () => {
  const values = new Map<string, unknown>();
  const listener = vi.fn<(items: object) => void>();
  const get = vi.fn<(key: string) => Promise<object>>(async (key: string) => {
    await Promise.resolve();
    return { [key]: values.get(key) };
  });
  const set = vi.fn<(items: object) => Promise<void>>(async (items: object) => {
    await Promise.resolve();
    const entries: [string, unknown][] = Object.entries(items);
    for (const [key, value] of entries) {
      values.set(key, value);
    }
    listener(items);
  });
  vi.stubGlobal("chrome", {
    runtime: { id: "extension-id" },
    storage: {
      local: { get, set },
      onChanged: {
        addListener: vi.fn<() => void>(),
        removeListener: vi.fn<() => void>(),
      },
    },
  });
  return { values, get, set };
};

describe("provider usage", () => {
  it("reads OpenAI and compatible alias token counts without double counting and ignores invalid payloads", () => {
    expect(
      readProviderUsage({
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 340,
          total_tokens: 1540,
          prompt_tokens_details: { cached_tokens: 800, cache_write_tokens: 50 },
        },
      })
    ).toStrictEqual({ input: 1200, output: 340, cache: 850 });
    expect(tokenTotal({ input: 1200, output: 340, cache: 850 })).toBe(1540);
    expect([
      readProviderUsage({
        usage: {
          input_tokens: 90,
          output_tokens: 10,
          cache_read_input_tokens: 40,
          cache_creation_input_tokens: 15,
        },
      }),
      readProviderUsage({
        usage: {
          prompt_tokens: 30,
          completion_tokens: 4,
          cached_tokens: 12,
          prompt_cache_hit_tokens: 12,
        },
      }),
      readProviderUsage({
        usage: {
          prompt_tokens: 30,
          completion_tokens: 4,
          prompt_cache_hit_tokens: 12,
        },
      }),
    ]).toStrictEqual([
      { input: 90, output: 10, cache: 55 },
      { input: 30, output: 4, cache: 12 },
      { input: 30, output: 4, cache: 12 },
    ]);
    expect(
      [
        {},
        { usage: { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 } },
        { usage: { prompt_tokens: "12", completion_tokens: "3" } },
        { usage: ["prompt_tokens"] },
      ].map((payload) => readProviderUsage(payload))
    ).toStrictEqual([null, null, null, null]);
  });

  it("formats compact and exact token counts across unit boundaries", () => {
    const cases = [
      [0, "0", "0"],
      [999, "999", "999"],
      [1000, "1K", "1,000"],
      [1499, "1.5K", "1,499"],
      [9949, "9.9K", "9,949"],
      [9950, "10K", "9,950"],
      [12_340, "12.3K", "12,340"],
      [999_949, "999.9K", "999,949"],
      [999_950, "1M", "999,950"],
      [1_500_000, "1.5M", "1,500,000"],
      [12_340_000, "12.3M", "12,340,000"],
      [999_950_000, "1B", "999,950,000"],
      [1_500_000_000, "1.5B", "1,500,000,000"],
    ] as const;
    expect(
      cases.map(([value]) => [
        value,
        formatTokenCount(value),
        formatExactTokens(value),
      ])
    ).toStrictEqual(cases);
  });
});

describe("stored totals", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("accumulates concurrent provider usage without dropping a write", async () => {
    const { values } = memoryStorage();
    await Promise.all([
      addTokenUsage({ input: 1, output: 2, cache: 3 }),
      addTokenUsage({ input: 10, output: 20, cache: 30 }),
      addTokenUsage({ input: 100, output: 200, cache: 300 }),
    ]);
    expect(values.get(TOKEN_USAGE_KEY)).toStrictEqual({
      input: 111,
      output: 222,
      cache: 333,
    });
    await expect(loadTokenUsage()).resolves.toStrictEqual({
      input: 111,
      output: 222,
      cache: 333,
    });
  });

  it("keeps stored totals intact across transient read and write failures", async () => {
    const { values, get, set } = memoryStorage();
    await addTokenUsage({ input: 4, output: 5, cache: 6 });
    set.mockRejectedValueOnce(new Error("quota"));
    await expect(
      addTokenUsage({ input: 1, output: 1, cache: 1 })
    ).resolves.toBeUndefined();
    const afterFailedWrite = values.get(TOKEN_USAGE_KEY);
    await addTokenUsage({ input: 2, output: 0, cache: 0 });
    expect({
      afterFailedWrite,
      afterRetry: values.get(TOKEN_USAGE_KEY),
    }).toStrictEqual({
      afterFailedWrite: { input: 4, output: 5, cache: 6 },
      afterRetry: { input: 6, output: 5, cache: 6 },
    });

    set.mockClear();
    get.mockRejectedValueOnce(new Error("unavailable"));
    const failedRead = await loadTokenUsage();
    get.mockRejectedValueOnce(new Error("unavailable"));
    await expect(
      addTokenUsage({ input: 10, output: 2, cache: 0 })
    ).resolves.toBeUndefined();
    expect({
      failedRead,
      setCalls: set.mock.calls.length,
    }).toStrictEqual({
      failedRead: { input: 0, output: 0, cache: 0 },
      setCalls: 0,
    });
    await addTokenUsage({ input: 10, output: 2, cache: 0 });
    await expect(loadTokenUsage()).resolves.toStrictEqual({
      input: 16,
      output: 7,
      cache: 6,
    });
  });

  it("stores usage in localStorage outside the extension and notifies only for local token changes", async () => {
    const values = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
    });
    await addTokenUsage({ input: 1500, output: 20, cache: 0 });
    expect(JSON.parse(values.get(TOKEN_USAGE_KEY) ?? "null")).toStrictEqual({
      input: 1500,
      output: 20,
      cache: 0,
    });
    await expect(loadTokenUsage()).resolves.toStrictEqual({
      input: 1500,
      output: 20,
      cache: 0,
    });

    const changes: TokenUsage[] = [];
    let listener!: (
      changes: Record<string, { newValue?: unknown }>,
      area: string
    ) => void;
    const removeListener = vi.fn<() => void>();
    vi.stubGlobal("chrome", {
      runtime: { id: "extension-id" },
      storage: {
        local: { get: vi.fn<() => void>(), set: vi.fn<() => void>() },
        onChanged: {
          addListener: (handler: typeof listener) => {
            listener = handler;
          },
          removeListener,
        },
      },
    });
    const stop = watchTokenUsage((usage) => {
      changes.push(usage);
    });
    listener(
      { [TOKEN_USAGE_KEY]: { newValue: { input: 2000, output: 5, cache: 1 } } },
      "local"
    );
    listener(
      { "subline.settings.v1": { newValue: { enabled: false } } },
      "local"
    );
    listener({ [TOKEN_USAGE_KEY]: { newValue: { input: 9 } } }, "session");
    expect(changes).toStrictEqual([{ input: 2000, output: 5, cache: 1 }]);
    stop();
    expect(removeListener).toHaveBeenCalledOnce();
  });
});
