import { IDBFactory } from 'fake-indexeddb';
import { locks } from 'node:worker_threads';
import { vi } from 'vitest';

type Listener = (changes: Record<string, chrome.storage.StorageChange>, area: string) => void;

type PermissionListener = (value: chrome.permissions.Permissions) => void;

export function extensionPermissions() {
  return {
    contains: vi.fn().mockResolvedValue(true),
    onAdded: { addListener: vi.fn<(listener: PermissionListener) => void>() },
    onRemoved: { addListener: vi.fn<(listener: PermissionListener) => void>() },
  };
}

export function sessionStorage(stored = new Map<string, unknown>()) {
  return {
    stored,
    get: vi.fn(async (keys: string | string[] | null): Promise<object> => {
      const selected =
        keys === null ? [...stored.keys()] : typeof keys === 'string' ? [keys] : keys;
      return Object.fromEntries(
        selected
          .filter((key) => stored.has(key))
          .map((key) => [key, structuredClone(stored.get(key))]),
      );
    }),
    set: vi.fn(async (items: object) => {
      const entries: [string, unknown][] = Object.entries(items);
      for (const [key, value] of entries) stored.set(key, structuredClone(value));
    }),
    remove: vi.fn(async (keys: string[]) => {
      for (const key of keys) stored.delete(key);
    }),
  };
}

export function extensionStorage(stored = new Map<string, unknown>()) {
  const listeners: Listener[] = [];
  if (!locks)
    throw new Error(
      `Node ${process.version} has no Web Locks API; run tests with the Node in .nvmrc.`,
    );
  vi.stubGlobal('indexedDB', new IDBFactory());
  vi.stubGlobal('navigator', { language: navigator.language, locks });
  return {
    stored,
    local: {
      setAccessLevel: vi.fn().mockResolvedValue(undefined),
      get: vi.fn(async (key: string): Promise<object> =>
        stored.has(key) ? { [key]: structuredClone(stored.get(key)) } : {},
      ),
      set: vi.fn(async (items: object) => {
        const changes: Record<string, chrome.storage.StorageChange> = {};
        const entries: [string, unknown][] = Object.entries(items);
        for (const [key, value] of entries) {
          changes[key] = { oldValue: stored.get(key), newValue: structuredClone(value) };
          stored.set(key, structuredClone(value));
        }
        for (const listener of listeners) listener(changes, 'local');
      }),
    },
    onChanged: {
      addListener: vi.fn((listener: Listener) => {
        listeners.push(listener);
      }),
    },
  };
}
