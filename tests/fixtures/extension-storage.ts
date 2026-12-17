import { locks } from "node:worker_threads";

import { IDBFactory } from "fake-indexeddb";
import { vi } from "vitest";

type Listener = (
  changes: Record<string, chrome.storage.StorageChange>,
  area: string
) => void;

type PermissionListener = (value: chrome.permissions.Permissions) => void;

export const extensionPermissions = () => ({
  contains: vi.fn().mockResolvedValue(true),
  onAdded: { addListener: vi.fn<(listener: PermissionListener) => void>() },
  onRemoved: { addListener: vi.fn<(listener: PermissionListener) => void>() },
});

const selectKeys = (
  stored: Map<string, unknown>,
  keys: string | string[] | null
): string[] => {
  if (keys === null) {
    return [...stored.keys()];
  }
  if (typeof keys === "string") {
    return [keys];
  }
  return keys;
};

export const sessionStorage = (stored = new Map<string, unknown>()) => ({
  stored,
  get: vi.fn(async (keys: string | string[] | null): Promise<object> => {
    await Promise.resolve();
    const selected = selectKeys(stored, keys);
    return Object.fromEntries(
      selected
        .filter((key) => stored.has(key))
        .map((key) => [key, structuredClone(stored.get(key))])
    );
  }),
  set: vi.fn(async (items: object) => {
    await Promise.resolve();
    const entries: [string, unknown][] = Object.entries(items);
    for (const [key, value] of entries) {
      stored.set(key, structuredClone(value));
    }
  }),
  remove: vi.fn(async (keys: string[]) => {
    await Promise.resolve();
    for (const key of keys) {
      stored.delete(key);
    }
  }),
});

export const extensionStorage = (stored = new Map<string, unknown>()) => {
  const listeners: Listener[] = [];
  if (locks === undefined) {
    throw new Error(
      `Node ${process.version} has no Web Locks API; run tests with the Node in .nvmrc.`
    );
  }
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("navigator", { language: navigator.language, locks });
  return {
    stored,
    local: {
      setAccessLevel: vi.fn().mockResolvedValue(undefined),
      get: vi.fn(async (key: string): Promise<object> => {
        await Promise.resolve();
        return stored.has(key)
          ? { [key]: structuredClone(stored.get(key)) }
          : {};
      }),
      set: vi.fn(async (items: object) => {
        await Promise.resolve();
        const changes: Record<string, chrome.storage.StorageChange> = {};
        const entries: [string, unknown][] = Object.entries(items);
        for (const [key, value] of entries) {
          changes[key] = {
            oldValue: stored.get(key),
            newValue: structuredClone(value),
          };
          stored.set(key, structuredClone(value));
        }
        for (const listener of listeners) {
          listener(changes, "local");
        }
      }),
    },
    onChanged: {
      addListener: vi.fn((listener: Listener) => {
        listeners.push(listener);
      }),
    },
  };
};
