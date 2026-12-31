import { readStoredTranslation } from "../shared/caption-translation";
import type { Settings } from "../shared/settings";

export const translationCacheLimit = 5000;

const PREFIX = "subline.translation.v3:";
const ORDER = "subline.translation.order:";

const readKeys = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((key): key is string => typeof key === "string")
    : [];

interface SavedTranslation {
  key: string;
  translation: string;
  provider: Settings["provider"];
}

export class TranslationStore {
  private writes: Promise<void> = Promise.resolve();
  private pending:
    | { entries: SavedTranslation[]; done: Promise<boolean> }
    | undefined;
  private readonly limit: number;

  constructor(limit = translationCacheLimit) {
    this.limit = limit;
  }

  async get(keys: readonly string[]): Promise<(string | null)[]> {
    try {
      for (;;) {
        const { writes } = this;
        // oxlint-disable-next-line eslint/no-await-in-loop -- retries sequentially when a concurrent write updates the write chain
        await writes;
        const stored: Record<string, unknown> =
          // oxlint-disable-next-line eslint/no-await-in-loop -- retries sequentially when a concurrent write updates the write chain
          await chrome.storage.session.get(keys.map((key) => PREFIX + key));
        if (writes !== this.writes) {
          continue;
        }
        return keys.map((key) => readStoredTranslation(stored[PREFIX + key]));
      }
    } catch {
      return keys.map(() => null);
    }
  }

  async save(entry: SavedTranslation): Promise<void> {
    if (this.pending) {
      this.pending.entries.push(entry);
    } else {
      const entries = [entry];
      const done = this.write(async () => {
        if (this.pending?.entries === entries) {
          this.pending = undefined;
        }
        await this.saveBatch(entries);
      });
      this.pending = { entries, done };
    }
    await this.pending.done;
  }

  private async saveBatch(entries: readonly SavedTranslation[]): Promise<void> {
    const orderKeys = [
      ...new Set(entries.map((entry) => ORDER + entry.provider)),
    ];
    const stored: Record<string, unknown> =
      await chrome.storage.session.get(orderKeys);
    const previous: Record<string, unknown> = orderKeys.some(
      (key) => !Array.isArray(stored[key])
    )
      ? await chrome.storage.session.get(null)
      : {};
    const orders = new Map(
      orderKeys.map((key) => [
        key,
        Array.isArray(stored[key])
          ? readKeys(stored[key])
          : Object.keys(previous)
              .filter((item) =>
                item.startsWith(`${PREFIX}["${key.slice(ORDER.length)}",`)
              )
              .map((item) => item.slice(PREFIX.length)),
      ])
    );
    const values = new Map<string, unknown>();
    for (const entry of entries) {
      const orderKey = ORDER + entry.provider;
      orders.set(orderKey, [
        ...(orders.get(orderKey) ?? []).filter((key) => key !== entry.key),
        entry.key,
      ]);
      values.set(PREFIX + entry.key, entry.translation);
    }
    const gone: string[] = [];
    for (const [key, order] of orders) {
      const evicted = order.splice(0, Math.max(0, order.length - this.limit));
      for (const item of evicted) {
        gone.push(PREFIX + item);
        values.delete(PREFIX + item);
      }
      values.set(key, order);
    }
    if (gone.length > 0) {
      await chrome.storage.session.remove(gone);
    }
    await chrome.storage.session.set(Object.fromEntries(values));
  }

  private async write(work: () => Promise<void>): Promise<boolean> {
    const previous = this.writes;
    const result = (async () => {
      await previous;
      try {
        await work();
        return true;
      } catch {
        return false;
      }
    })();
    this.writes = (async () => {
      await result;
    })();
    return await result;
  }
}
