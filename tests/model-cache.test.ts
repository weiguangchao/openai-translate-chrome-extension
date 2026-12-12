import { afterEach, expect, it, vi } from 'vitest';

const provider = { baseUrl: 'https://provider.example/api/v1/', apiKey: 'private-cache-key' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function cacheEnvironment(extension: boolean) {
  const stored = new Map<string, unknown>();
  const get = vi.fn(async (key: string): Promise<object> => ({ [key]: stored.get(key) }));
  const set = vi.fn(async (values: object) => {
    const entries: [string, unknown][] = Object.entries(values);
    for (const [key, value] of entries) stored.set(key, structuredClone(value));
  });
  const setItem = vi.fn((key: string, value: string) => stored.set(key, value));
  vi.stubGlobal(
    'chrome',
    extension ? { runtime: { id: 'extension' }, storage: { local: { get, set } } } : undefined,
  );
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem,
  });
  vi.resetModules();
  return { stored, get, set, setItem, cache: await import('../src/shared/storage') };
}

it('persists, refreshes, and isolates model lists by URL and API key in both extension and preview storage', async () => {
  for (const extension of [true, false]) {
    const { stored, cache } = await cacheEnvironment(extension);
    await cache.saveCachedModels(provider, ['model-a', 'model-b', 'model-a']);
    vi.resetModules();
    const reopened = await import('../src/shared/storage');
    const normalized = {
      baseUrl: 'https://provider.example/api/v1',
      apiKey: ' private-cache-key ',
    };
    await expect(reopened.loadCachedModels(normalized)).resolves.toEqual(['model-a', 'model-b']);
    await reopened.saveCachedModels(normalized, ['model-c', 'model-d']);
    await expect(reopened.loadCachedModels(provider)).resolves.toEqual(['model-c', 'model-d']);
    expect(stored.size).toBe(1);
    expect([...stored.keys()][0]).toMatch(/^subline\.models\.v1\.[a-f0-9]{64}$/);
    expect(JSON.stringify([...stored])).not.toContain(provider.apiKey);

    const otherUrl = { ...provider, baseUrl: 'https://provider.example/other/v1' };
    const otherKey = { ...provider, apiKey: 'another-cache-key' };
    await expect(reopened.loadCachedModels(otherUrl)).resolves.toEqual([]);
    await expect(reopened.loadCachedModels(otherKey)).resolves.toEqual([]);
    await reopened.saveCachedModels(otherUrl, ['model-e']);
    await reopened.saveCachedModels(otherKey, ['model-f']);
    await expect(reopened.loadCachedModels(otherUrl)).resolves.toEqual(['model-e']);
    await expect(reopened.loadCachedModels(otherKey)).resolves.toEqual(['model-f']);
  }
});

it('ignores invalid cache entries/credentials and preserves last list on write failures', async () => {
  for (const extension of [true, false]) {
    const { stored, cache, set, setItem } = await cacheEnvironment(extension);
    await cache.saveCachedModels(provider, ['model-a']);
    const key = [...stored.keys()][0];
    const malformed = [' model-a ', null, {}, 42, '', 'model-a', 'model-b'];
    stored.set(key, extension ? malformed : JSON.stringify(malformed));
    await expect(cache.loadCachedModels(provider)).resolves.toEqual(['model-a', 'model-b']);
    stored.set(key, extension ? {} : 'invalid json');
    await expect(cache.loadCachedModels(provider)).resolves.toEqual([]);
    await expect(cache.loadCachedModels({ ...provider, baseUrl: 'invalid' })).resolves.toEqual([]);
    await expect(cache.loadCachedModels({ ...provider, apiKey: '' })).resolves.toEqual([]);

    await cache.saveCachedModels(provider, ['model-a']);
    if (extension) set.mockRejectedValueOnce(new Error('Quota exceeded'));
    else
      setItem.mockImplementationOnce(() => {
        throw new Error('Quota exceeded');
      });
    await expect(cache.saveCachedModels(provider, ['model-b'])).rejects.toThrow(
      'could not be cached locally',
    );
    await expect(cache.loadCachedModels(provider)).resolves.toEqual(['model-a']);
  }
});
