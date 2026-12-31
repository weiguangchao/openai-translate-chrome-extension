import { translateCaptionBatch } from "../shared/api";
import type { TranslatedCaption } from "../shared/caption-translation";
import { t } from "../shared/i18n";
import {
  planPlayback,
  slackSeconds,
  typicalLatency,
} from "../shared/playback-plan";
import type { PlaybackCue } from "../shared/playback-plan";
import {
  ProviderTimeoutError,
  RepeatedSourceError,
} from "../shared/provider-error";
import { wakeProviderRequests } from "../shared/provider/transport";
import { translationIdentity } from "../shared/settings";
import type { CaptionTranslationSettings } from "../shared/settings";
import type { TraceEvent } from "../shared/trace";
import { latencySampleLimit, translationBatchLimit } from "../shared/tuning";
import { TranslationStore } from "./translation-store";

interface Job {
  key: string;
  consumer: string;
  settings: CaptionTranslationSettings;
  text: string;
  pack?: string;
  promise: Promise<TranslatedCaption>;
  resolve: (value: TranslatedCaption) => void;
  reject: (error: Error) => void;
  controller?: AbortController;
  batch?: Job[];
  sent: boolean;
  ready: boolean;
}

interface Pack {
  id: string;
  keys: string[];
  cues: readonly PlaybackCue[];
}

interface SnapshotCue {
  key: string;
  cue: PlaybackCue;
}

interface Consumer {
  current?: string;
  packs: Pack[];
  snapshot: readonly SnapshotCue[];
  paused: boolean;
  held: boolean;
  time: number;
  rate: number;
}

const createConsumer = (overrides: Partial<Consumer> = {}): Consumer => ({
  packs: [],
  snapshot: [],
  paused: false,
  held: false,
  time: 0,
  rate: 1,
  ...overrides,
});

const subtitlesChangedError = (): Error =>
  new Error(
    t(
      "字幕已更新。",
      "Subtitles have changed.",
      "字幕已更新。",
      "字幕が更新されました。"
    )
  );

const createDeferred = <T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
} => {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred job promise is resolved asynchronously when a batch delivers its translation
  const promise = new Promise<T>((_resolve, _reject) => {
    resolve = _resolve;
    reject = _reject;
  });
  void promise.catch(() => null);
  return { promise, resolve, reject };
};

export class TranslationQueue {
  private readonly jobs = new Map<string, Job>();
  private readonly consumers = new Map<string, Consumer>();
  private backoff: { until: number; error: Error } | undefined;
  private readonly failed = new Map<string, Error>();
  private samples: number[] = [];
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private batches = 0;
  private readonly store: TranslationStore;
  private readonly trace?: (event: TraceEvent) => void;

  constructor(
    store = new TranslationStore(),
    trace?: (event: TraceEvent) => void
  ) {
    this.store = store;
    this.trace = trace;
  }

  static keyFor(settings: CaptionTranslationSettings, text: string): string {
    return JSON.stringify([...translationIdentity(settings), text]);
  }

  async lookup(
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<string | null> {
    const key = TranslationQueue.keyFor(settings, text);
    const pending = this.jobs.get(key)?.promise;
    const [cached] = await this.store.get([key]);
    if (cached !== null) {
      return cached;
    }
    const active = pending ?? this.jobs.get(key)?.promise;
    if (!active) {
      return null;
    }
    try {
      const item = await active;
      return item.translation;
    } catch {
      return null;
    }
  }

  async requestCaption(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<TranslatedCaption> {
    const key = TranslationQueue.keyFor(settings, text);
    const state: Consumer = this.consumers.get(consumer) ?? createConsumer();
    state.current = key;
    state.held = false;
    this.consumers.set(consumer, state);
    this.prune("keep");
    this.retainWindow();
    const failure = this.failed.get(key);
    if (failure) {
      throw failure;
    }
    const job = this.enqueue(key, settings, text, consumer);
    this.drain();
    return await job.promise;
  }

  // oxlint-disable-next-line typescript/promise-function-async -- returns a promise with a rejection listener attached so fire-and-forget callers do not trigger unhandled rejections on reset
  request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<string> {
    const result = this.requestCaption(consumer, settings, text).then(
      (item) => item.translation
    );
    void result.catch(() => null);
    return result;
  }

  async prefetch(
    consumer: string,
    settings: CaptionTranslationSettings,
    cues: readonly PlaybackCue[],
    time = 0,
    rate = 1
  ): Promise<(string | null)[]> {
    if (cues.length === 0) {
      this.consumers.delete(consumer);
      this.prune("abort");
      this.retainWindow();
      this.drain();
      return [];
    }
    const previous = this.consumers.get(consumer);
    const snapshot = cues.map((cue) => ({
      key: TranslationQueue.keyFor(settings, cue.text),
      cue,
    }));
    const state = createConsumer({
      current: snapshot.some(
        ({ key, cue }) =>
          cue.start <= time && time < cue.end && key === previous?.current
      )
        ? previous?.current
        : undefined,
      snapshot,
      paused: previous?.paused ?? false,
      time,
      rate,
    });
    this.consumers.set(consumer, state);
    this.prune("keep");
    this.retainWindow();
    const cached = await this.store.get(snapshot.map(({ key }) => key));
    if (this.consumers.get(consumer) !== state) {
      return cues.map(() => null);
    }
    const open = snapshot.filter(
      ({ key }, index) =>
        cached[index] === null &&
        !this.failed.has(key) &&
        !this.jobs.get(key)?.controller
    );
    const planned = planPlayback({
      time,
      rate,
      cues: open.map(({ cue }) => cue),
      samples: this.samples,
    });
    const packs: Pack[] = planned.map((request) => ({
      id: `${consumer}:${request.cues[0].start}:${request.cues[0].text}`,
      keys: request.cues.map((cue) =>
        TranslationQueue.keyFor(settings, cue.text)
      ),
      cues: request.cues,
    }));
    state.packs = packs;
    this.enqueuePlannedPacks(consumer, settings, planned, packs);
    this.drain();
    return await this.resolvePrefetchResults(snapshot, cached);
  }

  private enqueuePlannedPacks(
    consumer: string,
    settings: CaptionTranslationSettings,
    planned: ReturnType<typeof planPlayback>,
    packs: readonly Pack[]
  ): void {
    if (Date.now() < (this.backoff?.until ?? 0)) {
      return;
    }
    for (const [index, request] of planned.entries()) {
      const pack = packs[index];
      for (const [cueIndex, cue] of request.cues.entries()) {
        const key = pack.keys[cueIndex];
        if (this.failed.has(key)) {
          continue;
        }
        const job = this.enqueue(key, settings, cue.text, consumer, pack.id);
        if (!job.controller) {
          job.pack = pack.id;
        }
      }
    }
  }

  private async resolvePrefetchResults(
    snapshot: readonly SnapshotCue[],
    cached: readonly (string | null)[]
  ): Promise<(string | null)[]> {
    return await Promise.all(
      snapshot.map(async ({ key }, index): Promise<string | null> => {
        const hit = cached[index];
        if (hit !== null) {
          return hit;
        }
        const active = this.jobs.get(key)?.promise;
        if (!active) {
          return null;
        }
        try {
          const item = await active;
          return item.translation;
        } catch {
          return null;
        }
      })
    );
  }

  hold(consumer: string, time: number): void {
    const state = this.consumers.get(consumer);
    if (!state) {
      return;
    }
    this.consumers.set(consumer, {
      ...state,
      time,
      current: undefined,
      held: true,
      packs: [],
      snapshot: state.snapshot.filter(
        ({ key, cue }) =>
          cue.start <= time &&
          time < cue.end &&
          this.jobs.get(key)?.sent === true
      ),
    });
    this.prune("keep");
    this.retainWindow();
    this.drain();
  }

  release(consumers: readonly string[]): void {
    for (const consumer of consumers) {
      this.consumers.delete(consumer);
    }
    this.prune("abort");
    this.retainWindow();
    this.drain();
  }

  pause(consumer: string): void {
    const state = this.consumers.get(consumer);
    if (!state) {
      return;
    }
    state.paused = true;
    this.drain();
  }

  resume(consumer: string): void {
    const state = this.consumers.get(consumer);
    if (state?.paused !== true) {
      return;
    }
    state.paused = false;
    this.drain();
  }

  reset(): void {
    this.consumers.clear();
    this.samples = [];
    this.prune("abort");
    this.backoff = undefined;
    this.failed.clear();
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
  }

  private retainWindow(): void {
    const live = new Set<string>();
    for (const state of this.consumers.values()) {
      if (state.current !== undefined && state.current !== "") {
        live.add(state.current);
      }
      for (const { key } of state.snapshot) {
        live.add(key);
      }
    }
    for (const key of this.failed.keys()) {
      if (!live.has(key)) {
        this.failed.delete(key);
      }
    }
  }

  private async remember(job: Job, translation: string): Promise<void> {
    await this.store.save({
      key: job.key,
      translation,
      provider: job.settings.provider,
    });
  }

  private noteSample(ms: number): void {
    this.samples.push(ms);
    if (this.samples.length > latencySampleLimit * 4) {
      this.samples.splice(0, this.samples.length - latencySampleLimit * 4);
    }
  }

  private async hydrateJob(job: Job): Promise<void> {
    const [cached] = await this.store.get([job.key]);
    if (this.jobs.get(job.key) !== job || job.ready) {
      return;
    }
    if (cached !== null) {
      this.jobs.delete(job.key);
      job.resolve({
        translation: cached,
        provider: job.settings.provider,
      });
    } else if (this.backoff && Date.now() < this.backoff.until) {
      this.jobs.delete(job.key);
      job.reject(this.backoff.error);
    } else {
      job.ready = true;
    }
    this.drain();
  }

  private enqueue(
    key: string,
    settings: CaptionTranslationSettings,
    text: string,
    consumer: string,
    packId?: string
  ): Job {
    const pack = packId !== undefined && packId !== "" ? packId : undefined;
    const existing = this.jobs.get(key);
    if (existing) {
      if (!existing.controller && pack !== undefined) {
        existing.pack = pack;
        existing.ready = true;
      }
      return existing;
    }
    const { promise, resolve, reject } = createDeferred<TranslatedCaption>();
    const job: Job = {
      key,
      consumer,
      settings,
      text,
      ...(pack === undefined ? {} : { pack }),
      promise,
      resolve,
      reject,
      sent: false,
      ready: pack !== undefined,
    };
    this.jobs.set(key, job);
    if (job.ready) {
      return job;
    }
    void this.hydrateJob(job);
    return job;
  }

  private wanted(): Set<string> {
    return new Set(
      [...this.consumers.values()].flatMap((state) => [
        ...(state.current !== undefined && state.current !== ""
          ? [state.current]
          : []),
        ...state.snapshot.map(({ key }) => key),
      ])
    );
  }

  private prune(sent: "keep" | "abort"): void {
    const wanted = this.wanted();
    for (const [key, job] of this.jobs) {
      if (wanted.has(key) || (job.sent && sent === "keep")) {
        continue;
      }
      this.jobs.delete(key);
      job.reject(subtitlesChangedError());
      if (
        job.batch?.some((other) => this.jobs.get(other.key) === other) === true
      ) {
        continue;
      }
      job.controller?.abort();
    }
  }

  private inFlight(): number {
    const seen = new Set<AbortController>();
    for (const job of this.jobs.values()) {
      if (job.controller && !job.controller.signal.aborted) {
        seen.add(job.controller);
      }
    }
    return seen.size;
  }

  private orderedWaitingJobs(consumers: readonly Consumer[]): Job[] {
    const ordered = consumers.flatMap((state) =>
      state.current !== undefined && state.current !== "" ? [state.current] : []
    );
    for (const state of consumers) {
      for (const pack of state.packs) {
        ordered.push(...pack.keys);
      }
    }
    return [...new Set(ordered)].flatMap((key) => {
      const job = this.jobs.get(key);
      if (job?.ready !== true || job.controller) {
        return [];
      }
      return [job];
    });
  }

  private drain(): void {
    const consumers = [...this.consumers.values()].filter(
      (state) => !state.paused && !state.held
    );
    const waiting = this.orderedWaitingJobs(consumers);
    const now = Date.now();
    while (waiting.length > 0 && now >= (this.backoff?.until ?? 0)) {
      const [first] = waiting;
      const batch =
        first.pack !== undefined && first.pack !== ""
          ? waiting
              .filter((job) => job.pack === first.pack)
              .slice(0, translationBatchLimit)
          : [first];
      for (const job of batch) {
        waiting.splice(waiting.indexOf(job), 1);
      }
      this.run(batch);
    }
    this.scheduleSend(
      now,
      waiting.length > 0 || [...this.jobs.values()].some((job) => !job.sent)
    );
    wakeProviderRequests();
  }

  private scheduleSend(now: number, waiting: boolean): void {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    if (!waiting) {
      return;
    }
    const delay = Math.max(0, (this.backoff?.until ?? 0) - now);
    if (delay === 0) {
      return;
    }
    this.sendTimer = setTimeout(() => {
      this.sendTimer = undefined;
      this.drain();
    }, delay);
  }

  private run(batch: Job[]): void {
    const controller = new AbortController();
    for (const job of batch) {
      Object.assign(job, { controller, batch });
    }
    const [first] = batch;
    this.batches += 1;
    const id = this.batches;
    const created = Date.now();
    let sentAt: number | undefined;
    const delivered = new Set<number>();
    const state = this.consumers.get(first.consumer);
    const time = state?.time ?? 0;
    const rate = state?.rate ?? 1;
    const pack = state?.packs.find((item) => item.id === first.pack);
    const cues =
      pack?.cues.filter((_, index) =>
        batch.some((job) => job.key === pack.keys[index])
      ) ?? [];
    const start =
      cues.length > 0 ? Math.min(...cues.map((cue) => cue.start)) : time;
    const end =
      cues.length > 0 ? Math.max(...cues.map((cue) => cue.end)) : time;
    const slack = slackSeconds(start, time, rate);
    const predictedMs = typicalLatency(this.samples);
    const elapsed = () => Date.now() - (sentAt ?? created);
    const finish = (
      result: "ok" | "invalid" | "timeout" | "error" | "aborted"
    ) => {
      if (result === "ok" && sentAt !== undefined) {
        this.noteSample(elapsed());
      }
      this.trace?.({ e: "done", id, ms: elapsed(), result });
    };
    const reject = (failure: Error) => {
      const wanted = this.wanted();
      for (const job of batch) {
        if (this.jobs.get(job.key) !== job) {
          continue;
        }
        this.jobs.delete(job.key);
        if (wanted.has(job.key)) {
          this.failed.set(job.key, failure);
        }
        job.reject(failure);
      }
      this.drain();
    };
    this.trace?.({
      e: "batch",
      id,
      provider: first.settings.provider,
      tab: first.consumer,
      size: batch.length,
      videoTime: time,
      playbackRate: rate,
      start,
      end,
      predictedMs,
      slack: Math.round(slack * 100) / 100,
      inFlight: this.inFlight(),
      blocked: false,
      atRisk: predictedMs > Math.max(0, slack) * 1000,
    });
    const deliver = (index: number, translation: string) => {
      if (controller.signal.aborted) {
        return;
      }
      if (delivered.has(index)) {
        return;
      }
      if (delivered.size === 0) {
        this.trace?.({ e: "first", id, ms: elapsed() });
      }
      const job = batch.at(index);
      if (!job) {
        return;
      }
      delivered.add(index);
      void (async () => {
        await this.remember(job, translation);
        if (this.jobs.get(job.key) !== job) {
          return;
        }
        this.jobs.delete(job.key);
        job.resolve({ translation, provider: job.settings.provider });
        this.drain();
      })();
    };
    const work = translateCaptionBatch(
      first.settings,
      batch.map((job) => job.text),
      controller.signal,
      deliver,
      {
        canSend: () => {
          const current = batch.filter(
            (job) =>
              this.jobs.get(job.key) === job && job.controller === controller
          );
          if (controller.signal.aborted || current.length === 0) {
            return false;
          }
          if (current.some((job) => job.sent)) {
            return true;
          }
          if (this.backoff && Date.now() < this.backoff.until) {
            return false;
          }
          const live = [...this.consumers.values()].some(
            (item) =>
              !item.paused &&
              !item.held &&
              current.some(
                (job) =>
                  item.current === job.key ||
                  item.snapshot.some(({ key }) => key === job.key)
              )
          );
          if (live) {
            for (const job of current) {
              job.sent = true;
            }
            sentAt = Date.now();
            this.trace?.({ e: "sent", id });
          }
          return live;
        },
        priority: () => {
          const consumers = [...this.consumers.values()].filter(
            (item) => !item.paused
          );
          if (
            consumers.some((item) =>
              batch.some((job) => job.key === item.current)
            )
          ) {
            return 0;
          }
          return 1;
        },
      }
    );
    void (async () => {
      try {
        const results = await work;
        if (controller.signal.aborted) {
          finish("aborted");
          return;
        }
        finish(results ? "ok" : "invalid");
        if (!results) {
          reject(
            new Error(
              t(
                "Provider 回复非法信息流，无法翻译",
                "Provider returned an invalid response stream. Unable to translate.",
                "Provider 回傳無效的資料串流，無法翻譯",
                "Provider から無効なレスポンスストリームが返されたため、翻訳できません"
              )
            )
          );
          return;
        }
        for (const [index, translation] of results.entries()) {
          deliver(index, translation);
        }
        this.drain();
      } catch (error: unknown) {
        if (controller.signal.aborted) {
          finish("aborted");
          return;
        }
        if (error instanceof RepeatedSourceError) {
          finish("invalid");
          reject(error);
          return;
        }
        const failure =
          error instanceof Error
            ? error
            : new Error(
                t(
                  "翻译失败。",
                  "Translation failed.",
                  "翻譯失敗。",
                  "翻訳に失敗しました。"
                )
              );
        const timedOut = failure instanceof ProviderTimeoutError;
        finish(timedOut ? "timeout" : "error");
        if (!timedOut) {
          this.backoff = { until: Date.now() + 15_000, error: failure };
        }
        reject(failure);
      }
    })();
  }
}
