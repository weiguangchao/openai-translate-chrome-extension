import { afterEach, describe, expect, it, vi } from "vitest";

const provider = {
  baseUrl: "https://provider.example/api/v1/",
  apiKey: "private-cache-key",
};

const cacheEnvironment = async (extension: boolean) => {
  const stored = new Map<string, unknown>();
  const get = vi.fn<(key: string) => Promise<Record<string, unknown>>>(
    async (key) => {
      await Promise.resolve();
      return {
        [key]: stored.get(key),
      };
    }
  );
  const set = vi.fn<(values: Record<string, unknown>) => Promise<void>>(
    async (values) => {
      await Promise.resolve();
      const entries: [string, unknown][] = Object.entries(values);
      for (const [key, value] of entries) {
        stored.set(key, structuredClone(value));
      }
    }
  );
  const setItem = vi.fn<(key: string, value: string) => void>((key, value) => {
    stored.set(key, value);
  });
  vi.stubGlobal(
    "chrome",
    extension
      ? { runtime: { id: "extension" }, storage: { local: { get, set } } }
      : undefined
  );
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem,
  });
  vi.resetModules();
  return {
    stored,
    get,
    set,
    setItem,
    cache: await import("../src/shared/storage"),
  };
};

describe("model cache", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it.each([true, false])(
    "persists, refreshes, and isolates model lists by URL and API key (extension=%s)",
    async (extension) => {
      const { stored, cache } = await cacheEnvironment(extension);
      await cache.saveCachedModels(provider, ["model-a", "model-b", "model-a"]);
      vi.resetModules();
      const reopened = await import("../src/shared/storage");
      const normalized = {
        baseUrl: "https://provider.example/api/v1",
        apiKey: " private-cache-key ",
      };
      const initial = await reopened.loadCachedModels(normalized);
      await reopened.saveCachedModels(normalized, ["model-c", "model-d"]);
      const refreshed = await reopened.loadCachedModels(provider);
      const [storedKey] = stored.keys();
      expect({
        initial,
        refreshed,
        size: stored.size,
      }).toStrictEqual({
        initial: ["model-a", "model-b"],
        refreshed: ["model-c", "model-d"],
        size: 1,
      });
      expect(storedKey).toMatch(/^subline\.models\.v1\.[a-f0-9]{64}$/u);
      expect(JSON.stringify([...stored])).not.toContain(provider.apiKey);

      const otherUrl = {
        ...provider,
        baseUrl: "https://provider.example/other/v1",
      };
      const otherKey = { ...provider, apiKey: "another-cache-key" };
      const beforeOther = await Promise.all([
        reopened.loadCachedModels(otherUrl),
        reopened.loadCachedModels(otherKey),
      ]);
      await reopened.saveCachedModels(otherUrl, ["model-e"]);
      await reopened.saveCachedModels(otherKey, ["model-f"]);
      const afterOther = await Promise.all([
        reopened.loadCachedModels(otherUrl),
        reopened.loadCachedModels(otherKey),
      ]);
      expect({ beforeOther, afterOther }).toStrictEqual({
        beforeOther: [[], []],
        afterOther: [["model-e"], ["model-f"]],
      });
    }
  );

  it.each([true, false])(
    "ignores invalid cache entries/credentials and preserves last list on write failures (extension=%s)",
    async (extension) => {
      const { stored, cache, set, setItem } = await cacheEnvironment(extension);
      await cache.saveCachedModels(provider, ["model-a"]);
      const [key] = stored.keys();
      const malformed = [" model-a ", null, {}, 42, "", "model-a", "model-b"];
      stored.set(key, extension ? malformed : JSON.stringify(malformed));
      const filtered = await cache.loadCachedModels(provider);
      stored.set(key, extension ? {} : "invalid json");
      const invalidResults = await Promise.all([
        cache.loadCachedModels(provider),
        cache.loadCachedModels({ ...provider, baseUrl: "invalid" }),
        cache.loadCachedModels({ ...provider, apiKey: "" }),
      ]);
      expect({ filtered, invalidResults }).toStrictEqual({
        filtered: ["model-a", "model-b"],
        invalidResults: [[], [], []],
      });

      await cache.saveCachedModels(provider, ["model-a"]);
      if (extension) {
        set.mockRejectedValueOnce(new Error("Quota exceeded"));
      } else {
        setItem.mockImplementationOnce(() => {
          throw new Error("Quota exceeded");
        });
      }
      await expect(
        cache.saveCachedModels(provider, ["model-b"])
      ).rejects.toThrow("could not be cached locally");
      await expect(cache.loadCachedModels(provider)).resolves.toStrictEqual([
        "model-a",
      ]);
    }
  );
});
