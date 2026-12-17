import { readStoredTranslation } from "../shared/caption-translation";
import type { Settings } from "../shared/settings";

export const translationCacheLimit = 5000;

const PREFIX = "subline.translation.v3:";
const PREVIEW = "subline.translation.preview:";
const PREVIEW_KEYS = "subline.translation.preview.keys";
const ORDER = "subline.translation.order:";

const readKeys = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.filter((key): key is string => typeof key === "string")
    : [];

export interface StoredTranslation {
  readonly translation: string;
  readonly primary: boolean;
}

interface SavedTranslation {
  key: string;
  translation: string;
  provider: Settings["provider"];
  temporary: boolean;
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

  async get(
    entries: readonly { key: string; primary?: string }[],
    includePreview = true
  ): Promise<(StoredTranslation | null)[]> {
    try {
      for (;;) {
        const { writes } = this;
        // oxlint-disable-next-line eslint/no-await-in-loop -- retries sequentially when a concurrent write updates the write chain
        await writes;
        const stored: Record<string, unknown> =
          // oxlint-disable-next-line eslint/no-await-in-loop -- retries sequentially when a concurrent write updates the write chain
          await chrome.storage.session.get(
            entries.flatMap(({ key, primary }) =>
              primary !== undefined && primary !== ""
                ? [PREFIX + primary, PREFIX + key, PREVIEW + key]
                : [PREFIX + key]
            )
          );
        if (writes !== this.writes) {
          continue;
        }
        return entries.map(({ key, primary }) => {
          const hasPrimary = primary !== undefined && primary !== "";
          const primaryText = hasPrimary
            ? readStoredTranslation(stored[PREFIX + primary])
            : null;
          if (primaryText !== null) {
            return { translation: primaryText, primary: true };
          }
          const text =
            readStoredTranslation(stored[PREFIX + key]) ??
            (hasPrimary && includePreview
              ? readStoredTranslation(stored[PREVIEW + key])
              : null);
          return text === null ? null : { translation: text, primary: false };
        });
      }
    } catch {
      return entries.map(() => null);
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

  async retainPreview(live: ReadonlySet<string>): Promise<boolean> {
    this.pending = undefined;
    return await this.write(async () => {
      const stored: Record<string, unknown> =
        await chrome.storage.session.get(PREVIEW_KEYS);
      const keys = readKeys(stored[PREVIEW_KEYS]);
      const gone = keys.filter((key) => !live.has(key));
      if (!gone.length) {
        return;
      }
      await chrome.storage.session.remove(gone.map((key) => PREVIEW + key));
      await chrome.storage.session.set({
        [PREVIEW_KEYS]: keys.filter((key) => live.has(key)),
      });
    });
  }

  private async saveBatch(entries: readonly SavedTranslation[]): Promise<void> {
    const orderKeys = [
      ...new Set(
        entries.map((entry) =>
          entry.temporary ? PREVIEW_KEYS : ORDER + entry.provider
        )
      ),
    ];
    const stored: Record<string, unknown> =
      await chrome.storage.session.get(orderKeys);
    const previous: Record<string, unknown> = orderKeys.some(
      (key) => key !== PREVIEW_KEYS && !Array.isArray(stored[key])
    )
      ? await chrome.storage.session.get(null)
      : {};
    const orders = new Map(
      orderKeys.map((key) => [
        key,
        Array.isArray(stored[key]) || key === PREVIEW_KEYS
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
      const orderKey = entry.temporary ? PREVIEW_KEYS : ORDER + entry.provider;
      orders.set(orderKey, [
        ...(orders.get(orderKey) ?? []).filter((key) => key !== entry.key),
        entry.key,
      ]);
      values.set(
        (entry.temporary ? PREVIEW : PREFIX) + entry.key,
        entry.translation
      );
    }
    const gone: string[] = [];
    for (const [key, order] of orders) {
      if (key !== PREVIEW_KEYS) {
        const evicted = order.splice(0, Math.max(0, order.length - this.limit));
        for (const item of evicted) {
          gone.push(PREFIX + item);
          values.delete(PREFIX + item);
        }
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
