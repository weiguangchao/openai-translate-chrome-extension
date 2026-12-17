import type { TimedCue } from "../cues";
import type { TimelineState } from "./protocol";

export class SourceCache {
  private current: TimelineState = {
    mode: "checking",
    source: null,
    language: null,
  };
  private version = 0;

  get state(): Readonly<Omit<TimelineState, "source">> & {
    readonly source: readonly Readonly<TimedCue>[] | null;
  } {
    return this.current;
  }

  get revision(): number {
    return this.version;
  }
  private key = "";
  private resource = "";
  private controller = new AbortController();
  private pending = false;
  private loaded = false;
  private retryAt = 0;

  private readonly changed: () => void;

  constructor(changed: () => void) {
    this.changed = changed;
  }

  select(video: string, track: string, language: string | null): void {
    const key = JSON.stringify([video, track, language]);
    if (key === this.key) {
      return;
    }
    this.clear();
    this.key = key;
    this.current = {
      mode: "checking",
      source: null,
      sourceId: key,
      language,
    };
  }

  update(
    patch: Partial<Pick<TimelineState, "mode" | "source" | "failure">>
  ): void {
    this.current = { ...this.current, ...patch };
    this.version += 1;
  }

  load(
    resource: string,
    read: (signal: AbortSignal) => Promise<TimedCue[]>,
    fallback: TimedCue[] | null = null
  ): void {
    if (this.loaded) {
      return;
    }
    if (resource !== this.resource) {
      this.stop();
      this.resource = resource;
    }
    if (this.pending || Date.now() < this.retryAt) {
      return;
    }
    this.pending = true;
    const active = this.controller;
    void this.loadSource(active, read, fallback);
  }

  private async loadSource(
    active: AbortController,
    read: (signal: AbortSignal) => Promise<TimedCue[]>,
    fallback: TimedCue[] | null
  ): Promise<void> {
    try {
      const source = await read(active.signal);
      if (active.signal.aborted) {
        return;
      }
      this.current = {
        ...this.current,
        mode: "model",
        source,
        failure: undefined,
      };
      this.loaded = true;
      this.version += 1;
      this.changed();
    } catch {
      if (active.signal.aborted) {
        return;
      }
      this.retryAt = Date.now() + 15_000;
      this.current = {
        ...this.current,
        mode: "model",
        source: fallback,
        failure: "download",
      };
      this.version += 1;
      this.changed();
    } finally {
      if (!active.signal.aborted) {
        this.pending = false;
      }
    }
  }

  stop(): void {
    this.controller.abort();
    this.controller = new AbortController();
    this.pending = false;
    this.retryAt = 0;
  }

  clear(): void {
    this.stop();
    this.key = "";
    this.resource = "";
    this.loaded = false;
    this.current = { mode: "checking", source: null, language: null };
    this.version += 1;
  }
}

export const mediaIdentity = (value: string): string => {
  const url = new URL(value);
  const names = [...url.searchParams.keys()];
  for (const name of names) {
    if (
      /^(?:token|access_token|auth|authorization|jwt|policy|signature|key-pair-id|expires?|exp|hdnea|hdnts|x-amz-.+)$/iu.test(
        name
      )
    ) {
      url.searchParams.delete(name);
    }
  }
  url.hash = "";
  url.searchParams.sort();
  return url.href;
};
