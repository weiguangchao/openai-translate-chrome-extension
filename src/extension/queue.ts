/* oxlint-disable eslint/max-classes-per-file -- TranslationQueue and HybridTranslationQueue are both exported from this module */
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
  fallback?: CaptionTranslationSettings;
  deadline?: AbortSignal;
  observers: Set<(signal: AbortSignal) => void>;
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
  translated: Set<string>;
  settings?: CaptionTranslationSettings;
  paused: boolean;
  held: boolean;
  stopped: boolean;
  recovery: boolean;
  checked: boolean;
  synced: boolean;
  time: number;
  rate: number;
}

const createConsumer = (overrides: Partial<Consumer> = {}): Consumer => ({
  packs: [],
  snapshot: [],
  translated: new Set(),
  paused: false,
  held: false,
  stopped: false,
  recovery: false,
  checked: false,
  synced: false,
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

const firstTranslation = async <T>(
  first: Promise<T>,
  second: Promise<T>
): Promise<T> => {
  try {
    return await Promise.any([first, second]);
  } catch (error: unknown) {
    if (error instanceof AggregateError) {
      const reasons: unknown[] = error.errors;
      const reason = reasons[0] ?? reasons[1];
      if (reason instanceof Error) {
        throw reason;
      }
    }
    throw error;
  }
};

export class TranslationQueue {
  private readonly jobs = new Map<string, Job>();
  private readonly consumers = new Map<string, Consumer>();
  private readonly catchUp = new Map<
    string,
    { target: Set<string>; translated: boolean }
  >();
  private backoff: { until: number; error: Error } | undefined;
  private readonly failed = new Map<string, Error>();
  private samples: number[] = [];
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private batches = 0;
  private usesPreview = false;
  private readonly store: TranslationStore;
  private readonly trace?: (event: TraceEvent) => void;
  private readonly fallbackAllowed: () => boolean;
  private readonly onCaughtUp?: (consumer: string) => void;
  private readonly onWindowSync?: (consumer: string) => void;
  private readonly nextBatchId: () => number;

  constructor(
    store = new TranslationStore(),
    trace?: (event: TraceEvent) => void,
    fallbackAllowed: () => boolean = () => true,
    onCaughtUp?: (consumer: string) => void,
    onWindowSync?: (consumer: string) => void,
    nextBatchId?: () => number
  ) {
    this.store = store;
    this.trace = trace;
    this.fallbackAllowed = fallbackAllowed;
    this.onCaughtUp = onCaughtUp;
    this.onWindowSync = onWindowSync;
    this.nextBatchId =
      nextBatchId ??
      (() => {
        this.batches += 1;
        return this.batches;
      });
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
    const [cached] = await this.store.get([{ key }]);
    if (cached !== null) {
      return cached.translation;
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
    text: string,
    options?: {
      fallback?: CaptionTranslationSettings;
      onProviderTranslation?: () => void;
    }
  ): Promise<TranslatedCaption> {
    if (options?.fallback && !this.fallbackAllowed()) {
      throw subtitlesChangedError();
    }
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
    const job = this.enqueue(key, settings, text, consumer, {
      fallback: options?.fallback,
    });
    this.drain();
    const onProviderTranslation = options?.onProviderTranslation;
    const result = await job.promise;
    if (
      onProviderTranslation &&
      job.ready &&
      this.consumers.get(consumer) === state &&
      state.current === key
    ) {
      onProviderTranslation();
    }
    return result;
  }

  // oxlint-disable-next-line typescript/promise-function-async -- returns a promise with a rejection listener attached so fire-and-forget callers do not trigger unhandled rejections on reset
  request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    options?: {
      fallback?: CaptionTranslationSettings;
      onProviderTranslation?: () => void;
    }
  ): Promise<string> {
    const result = this.requestCaption(consumer, settings, text, options).then(
      (item) => item.translation
    );
    void result.catch(() => null);
    return result;
  }

  prefetchWindow(consumer: string): object | undefined {
    const state = this.consumers.get(consumer);
    return state && state.snapshot.length > 0 ? state : undefined;
  }

  untranslated(
    consumer: string
  ): { settings: CaptionTranslationSettings; texts: string[] } | undefined {
    const state = this.consumers.get(consumer);
    if (
      !state ||
      state.held ||
      !state.checked ||
      !state.settings ||
      state.snapshot.length === 0
    ) {
      return undefined;
    }
    const texts = state.snapshot
      .filter(({ key }) => !state.translated.has(key))
      .map(({ cue }) => cue.text);
    return texts.length > 0 ? { settings: state.settings, texts } : undefined;
  }

  async retainedPreview(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    fallback: CaptionTranslationSettings
  ): Promise<TranslatedCaption | null> {
    if (!this.fallbackAllowed()) {
      return null;
    }
    const state = this.consumers.get(consumer);
    if (state?.stopped !== true) {
      return null;
    }
    const key = TranslationQueue.keyFor(settings, text);
    if (!state.snapshot.some((item) => item.key === key)) {
      return null;
    }
    const pending = this.jobs.get(key);
    if (pending?.sent === true) {
      return await pending.promise.catch(() => null);
    }
    const [cached] = await this.store.get(
      [{ key, primary: TranslationQueue.keyFor(fallback, text) }],
      true
    );
    if (!this.fallbackAllowed() || cached === null) {
      return null;
    }
    return {
      translation: cached.translation,
      provider: cached.primary ? fallback.provider : settings.provider,
    };
  }

  retainOnly(consumer: string, keys: ReadonlySet<string>): void {
    const state = this.consumers.get(consumer);
    if (!state) {
      return;
    }
    const snapshot = state.snapshot.filter(({ key }) => keys.has(key));
    if (state.stopped && snapshot.length === state.snapshot.length) {
      return;
    }
    if (snapshot.length > 0) {
      this.consumers.set(consumer, {
        ...state,
        current: undefined,
        held: true,
        stopped: true,
        checked: false,
        packs: [],
        translated: new Set(),
        snapshot,
      });
    } else {
      this.consumers.delete(consumer);
    }
    this.prune("keep");
    this.retainWindow();
    this.drain();
  }

  async prefetch(
    consumer: string,
    settings: CaptionTranslationSettings,
    cues: readonly PlaybackCue[],
    time = 0,
    rate = 1,
    options?: { fallback?: CaptionTranslationSettings }
  ): Promise<(string | null)[]> {
    if (cues.length === 0) {
      this.consumers.delete(consumer);
      this.catchUp.delete(consumer);
      this.prune("abort");
      this.retainWindow();
      this.drain();
      this.onWindowSync?.(consumer);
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
      settings,
      paused: previous?.paused ?? false,
      checked: false,
      time,
      rate,
    });
    this.consumers.set(consumer, state);
    this.prune("keep");
    this.retainWindow();
    const fallback = options?.fallback;
    const cached = await this.store.get(
      snapshot.map(({ key, cue }) => ({
        key,
        primary: fallback
          ? TranslationQueue.keyFor(fallback, cue.text)
          : undefined,
      }))
    );
    if (this.consumers.get(consumer) !== state) {
      return cues.map(() => null);
    }
    state.checked = true;
    for (const [index, { key }] of snapshot.entries()) {
      if (cached[index] !== null) {
        state.translated.add(key);
      }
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
    this.enqueuePlannedPacks(consumer, settings, planned, packs, options);
    this.drain();
    this.checkCatchUp(consumer);
    this.onWindowSync?.(consumer);
    return await this.resolvePrefetchResults(snapshot, cached);
  }

  private enqueuePlannedPacks(
    consumer: string,
    settings: CaptionTranslationSettings,
    planned: ReturnType<typeof planPlayback>,
    packs: readonly Pack[],
    options?: { fallback?: CaptionTranslationSettings }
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
        if (options?.fallback && !this.fallbackAllowed()) {
          continue;
        }
        const job = this.enqueue(key, settings, cue.text, consumer, {
          pack: pack.id,
          fallback: options?.fallback,
        });
        if (!job.controller) {
          job.pack = pack.id;
        }
      }
    }
  }

  private async resolvePrefetchResults(
    snapshot: readonly SnapshotCue[],
    cached: readonly ({ translation: string } | null)[]
  ): Promise<(string | null)[]> {
    return await Promise.all(
      snapshot.map(async ({ key }, index): Promise<string | null> => {
        const hit = cached[index]?.translation;
        if (hit !== undefined) {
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
    this.catchUp.delete(consumer);
    const state = this.consumers.get(consumer);
    if (!state) {
      return;
    }
    this.consumers.set(consumer, {
      ...state,
      time,
      current: undefined,
      held: true,
      stopped: false,
      checked: false,
      packs: [],
      translated: new Set(),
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
      this.catchUp.delete(consumer);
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

  recoveryState(consumer: string, paused: boolean, synced: boolean): void {
    const state = this.consumers.get(consumer);
    if (state?.recovery !== true) {
      return;
    }
    state.paused = paused;
    state.synced = synced;
    state.held = !synced || !state.checked;
    this.drain();
  }

  async recover(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    fallback: CaptionTranslationSettings,
    paused: boolean,
    synced: boolean,
    onStart: (signal: AbortSignal) => void,
    valid: () => boolean = () => true
  ): Promise<TranslatedCaption | null> {
    const key = TranslationQueue.keyFor(settings, text);
    const previous = this.consumers.get(consumer);
    const state: Consumer =
      previous?.recovery === true && previous.current === key
        ? previous
        : createConsumer({
            paused,
            held: !synced,
            recovery: true,
          });
    state.paused = paused;
    state.synced = synced;
    state.held = true;
    state.checked = false;
    const cleaned = this.store.retainPreview(this.wanted());
    this.consumers.set(consumer, state);
    const includePreview = await cleaned;
    const [cached] = await this.store.get(
      [{ key, primary: TranslationQueue.keyFor(fallback, text) }],
      includePreview
    );
    if (
      this.consumers.get(consumer) !== state ||
      !valid() ||
      !this.fallbackAllowed()
    ) {
      return null;
    }
    if (cached !== null) {
      return {
        translation: cached.translation,
        provider: cached.primary ? fallback.provider : settings.provider,
      };
    }
    if (!includePreview) {
      return null;
    }
    const failure = this.failed.get(key);
    if (failure) {
      throw failure;
    }
    state.current = key;
    state.checked = true;
    state.held = !state.synced;
    this.retainWindow();
    const job = this.enqueue(key, settings, text, consumer, {
      fallback,
      checked: true,
    });
    job.observers.add(onStart);
    if (job.deadline) {
      onStart(job.deadline);
    }
    this.drain();
    try {
      return await job.promise;
    } finally {
      job.observers.delete(onStart);
    }
  }

  releaseRecovery(consumer: string): void {
    this.consumers.delete(consumer);
    this.prune("keep");
    this.retainWindow();
    this.drain();
  }

  cancelFallback(): void {
    const controllers = new Set<AbortController>();
    for (const [key, job] of this.jobs) {
      if (!job.fallback || job.sent) {
        continue;
      }
      this.jobs.delete(key);
      job.reject(subtitlesChangedError());
      if (job.controller) {
        controllers.add(job.controller);
      }
    }
    for (const controller of controllers) {
      controller.abort();
    }
    this.drain();
  }

  reset(): void {
    this.consumers.clear();
    this.catchUp.clear();
    this.samples = [];
    this.prune("abort");
    this.backoff = undefined;
    this.failed.clear();
    if (this.usesPreview) {
      void this.store.retainPreview(new Set());
    }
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
    if (this.usesPreview) {
      void this.store.retainPreview(live);
    }
  }

  private async remember(job: Job, translation: string): Promise<void> {
    if (job.fallback && !this.wanted().has(job.key)) {
      return;
    }
    await this.store.save({
      key: job.key,
      translation,
      provider: job.settings.provider,
      temporary: Boolean(job.fallback),
    });
    if (job.fallback) {
      await this.store.retainPreview(this.wanted());
    }
  }

  private noteSample(ms: number): void {
    this.samples.push(ms);
    if (this.samples.length > latencySampleLimit * 4) {
      this.samples.splice(0, this.samples.length - latencySampleLimit * 4);
    }
  }

  private noteTranslated(key: string): void {
    if (!this.onCaughtUp && !this.onWindowSync) {
      return;
    }
    for (const [consumer, state] of this.consumers) {
      const inSnapshot = state.snapshot.some((item) => item.key === key);
      const entry = this.catchUp.get(consumer);
      const inTarget = entry?.target.has(key) ?? false;
      if (!inSnapshot && !inTarget) {
        continue;
      }
      if (inSnapshot) {
        state.translated.add(key);
      }
      if (entry) {
        entry.target.delete(key);
        if (!state.held) {
          entry.translated = true;
        }
      }
      this.checkCatchUp(consumer);
      if (state.checked && !state.held) {
        this.onWindowSync?.(consumer);
      }
    }
  }

  private plannedKeysFor(state: Consumer): {
    needed: ReturnType<typeof planPlayback>;
    neededKeys: string[];
  } {
    const remaining = state.snapshot.filter(
      ({ key }) => !state.translated.has(key)
    );
    const keyByCue = new Map(remaining.map(({ cue, key }) => [cue, key]));
    const needed = planPlayback({
      time: state.time,
      rate: state.rate,
      cues: remaining.map(({ cue }) => cue),
      samples: this.samples,
    });
    const neededKeys = needed.flatMap((pack) =>
      pack.cues.flatMap((cue) => {
        const key = keyByCue.get(cue);
        return key === undefined ? [] : [key];
      })
    );
    return { needed, neededKeys };
  }

  private updateCatchUpTarget(
    consumer: string,
    state: Consumer,
    neededKeys: readonly string[]
  ): void {
    const entry = this.catchUp.get(consumer);
    if (entry) {
      for (const key of entry.target) {
        const inSnapshot = state.snapshot.some((item) => item.key === key);
        if (state.translated.has(key) || (!inSnapshot && !this.jobs.has(key))) {
          entry.target.delete(key);
        }
      }
    }
    const needsReset = !entry || (entry.target.size === 0 && !entry.translated);
    if (needsReset && neededKeys.length > 0) {
      this.catchUp.set(consumer, {
        target: new Set(neededKeys),
        translated: entry?.translated ?? false,
      });
    }
  }

  private checkCatchUp(consumer: string): void {
    if (!this.onCaughtUp) {
      return;
    }
    const state = this.consumers.get(consumer);
    if (!state || state.held || !state.checked || state.snapshot.length === 0) {
      return;
    }
    const { needed, neededKeys } = this.plannedKeysFor(state);
    this.updateCatchUpTarget(consumer, state, neededKeys);
    if (state.translated.size === 0) {
      return;
    }
    if (needed.length === 0) {
      this.onCaughtUp(consumer);
      return;
    }
    const current = this.catchUp.get(consumer);
    if (!current || !current.translated || current.target.size > 0) {
      return;
    }
    if (neededKeys.some((key) => this.failed.has(key))) {
      return;
    }
    const typical = typicalLatency(this.samples) / 1000;
    if (
      slackSeconds(needed[0].cues[0].start, state.time, state.rate) >=
      2 * typical
    ) {
      this.onCaughtUp(consumer);
    }
  }

  private async hydrateJob(
    job: Job,
    fallback: CaptionTranslationSettings | undefined
  ): Promise<void> {
    const [cached] = await this.store.get([
      {
        key: job.key,
        primary: fallback
          ? TranslationQueue.keyFor(fallback, job.text)
          : undefined,
      },
    ]);
    if (this.jobs.get(job.key) !== job || job.ready) {
      return;
    }
    if (cached !== null) {
      this.jobs.delete(job.key);
      job.resolve({
        translation: cached.translation,
        provider:
          cached.primary && fallback
            ? fallback.provider
            : job.settings.provider,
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
    options?: {
      pack?: string;
      fallback?: CaptionTranslationSettings;
      checked?: boolean;
    }
  ): Job {
    const pack =
      options?.pack !== undefined && options.pack !== ""
        ? options.pack
        : undefined;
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
      ready: pack !== undefined || options?.checked === true,
      fallback: options?.fallback,
      observers: new Set(),
    };
    this.jobs.set(key, job);
    this.usesPreview ||= Boolean(options?.fallback);
    if (job.ready) {
      return job;
    }
    void this.hydrateJob(job, options?.fallback);
    return job;
  }

  private wanted(includeStopped = true): Set<string> {
    return new Set(
      [...this.consumers.values()].flatMap((state) => {
        if (!includeStopped && state.stopped) {
          return [];
        }
        return [
          ...(state.current !== undefined && state.current !== ""
            ? [state.current]
            : []),
          ...state.snapshot.map(({ key }) => key),
        ];
      })
    );
  }

  private prune(sent: "keep" | "abort"): void {
    const wanted = this.wanted(false);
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

  private splitRecoveryBatches(consumers: readonly Consumer[]): void {
    const split = new Set<AbortController>();
    for (const job of this.jobs.values()) {
      const { controller, batch } = job;
      if (
        !controller ||
        job.sent ||
        !batch ||
        batch.length < 2 ||
        split.has(controller)
      ) {
        continue;
      }
      const hasRecovering = consumers.some(
        (state) => state.recovery && state.current === job.key
      );
      if (!hasRecovering) {
        continue;
      }
      const hasPrimaryConsumer = consumers.some(
        (state) =>
          !state.recovery &&
          batch.some(
            (item) =>
              state.current === item.key ||
              state.snapshot.some(({ key }) => key === item.key)
          )
      );
      if (hasPrimaryConsumer) {
        continue;
      }
      split.add(controller);
      for (const item of batch) {
        if (
          this.jobs.get(item.key) !== item ||
          item.controller !== controller
        ) {
          continue;
        }
        item.controller = undefined;
        item.batch = undefined;
        if (
          consumers.some(
            (state) => state.recovery && state.current === item.key
          )
        ) {
          item.pack = undefined;
        }
      }
      controller.abort();
    }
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
    this.splitRecoveryBatches(consumers);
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
    const id = this.nextBatchId();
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
        for (const consumer of this.consumers.keys()) {
          this.checkCatchUp(consumer);
        }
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
        this.noteTranslated(job.key);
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
              (!item.recovery || batch.length === 1) &&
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
        onStart: (signal) => {
          for (const job of batch) {
            job.deadline = signal;
            for (const observer of job.observers) {
              observer(signal);
            }
          }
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

export class HybridTranslationQueue {
  private readonly microsoft: TranslationQueue;
  private readonly openai: TranslationQueue;
  private readonly microsoftStopped = new Set<string>();
  private readonly microsoftAllowed: () => boolean;
  private batches = 0;

  constructor(
    store = new TranslationStore(),
    trace?: (event: TraceEvent) => void,
    microsoftAllowed: () => boolean = () => true
  ) {
    this.microsoftAllowed = microsoftAllowed;
    const nextBatchId = () => {
      this.batches += 1;
      return this.batches;
    };
    this.microsoft = new TranslationQueue(
      store,
      trace,
      microsoftAllowed,
      undefined,
      undefined,
      nextBatchId
    );
    this.openai = new TranslationQueue(
      store,
      trace,
      () => true,
      (consumer) => {
        this.stopMicrosoft(consumer);
      },
      (consumer) => {
        if (this.microsoftStopped.has(consumer)) {
          this.syncMicrosoftPreviews(consumer);
        }
      },
      nextBatchId
    );
  }

  async lookup(
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<TranslatedCaption | null> {
    const queue =
      settings.provider === "microsoft" ? this.microsoft : this.openai;
    const translation = await queue.lookup(settings, text);
    return translation === null
      ? null
      : { translation, provider: settings.provider };
  }

  async recover(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    paused: boolean,
    synced: boolean,
    onStart: (signal: AbortSignal) => void,
    valid: () => boolean = () => true
  ): Promise<TranslatedCaption | null> {
    if (settings.provider !== "openai" || !this.microsoftAllowed()) {
      return null;
    }
    return await this.microsoft.recover(
      consumer,
      { ...settings, provider: "microsoft" },
      text,
      settings,
      paused,
      synced,
      onStart,
      valid
    );
  }

  recoveryState(consumer: string, paused: boolean, synced: boolean): void {
    this.microsoft.recoveryState(consumer, paused, synced);
  }

  releaseRecovery(consumer: string): void {
    this.microsoft.releaseRecovery(consumer);
  }

  cancelFallback(): void {
    this.microsoft.cancelFallback();
  }

  async prepare(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<TranslatedCaption> {
    const queue =
      settings.provider === "microsoft" ? this.microsoft : this.openai;
    return await queue.requestCaption(consumer, settings, text);
  }

  async request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string
  ): Promise<TranslatedCaption> {
    if (settings.provider === "microsoft") {
      return await this.microsoft.requestCaption(consumer, settings, text);
    }
    const microsoftSettings = { ...settings, provider: "microsoft" as const };
    const openai = this.openai.requestCaption(consumer, settings, text, {
      onProviderTranslation: () => {
        if (!this.openai.prefetchWindow(consumer)) {
          this.stopMicrosoft(consumer);
        }
      },
    });
    const microsoft = this.microsoftRequest(
      consumer,
      settings,
      microsoftSettings,
      text
    );
    return await firstTranslation(openai, microsoft);
  }

  async prefetch(
    consumer: string,
    settings: CaptionTranslationSettings,
    cues: readonly PlaybackCue[],
    time = 0,
    rate = 1
  ): Promise<(string | null)[]> {
    if (settings.provider === "microsoft") {
      return await this.microsoft.prefetch(
        consumer,
        settings,
        cues,
        time,
        rate
      );
    }
    const microsoftSettings = { ...settings, provider: "microsoft" as const };
    const openai = this.openai.prefetch(consumer, settings, cues, time, rate);
    const microsoft =
      cues.length === 0 ||
      !this.microsoftAllowed() ||
      this.microsoftStopped.has(consumer)
        ? Promise.resolve<(string | null)[]>([])
        : this.microsoft.prefetch(
            consumer,
            microsoftSettings,
            cues,
            time,
            rate,
            {
              fallback: settings,
            }
          );
    const [openaiResults, microsoftResults] = await Promise.all([
      openai,
      microsoft,
    ]);
    return cues.map(
      (_, index) => openaiResults[index] ?? microsoftResults[index] ?? null
    );
  }

  hold(consumer: string, time: number): void {
    this.microsoftStopped.delete(consumer);
    this.microsoft.hold(consumer, time);
    this.openai.hold(consumer, time);
  }

  pause(consumer: string): void {
    this.microsoft.pause(consumer);
    this.openai.pause(consumer);
  }

  resume(consumer: string): void {
    this.microsoft.resume(consumer);
    this.openai.resume(consumer);
  }

  release(consumers: readonly string[]): void {
    this.microsoft.release(consumers);
    this.openai.release(consumers);
    for (const consumer of consumers) {
      this.microsoftStopped.delete(consumer);
    }
  }

  reset(): void {
    this.microsoft.reset();
    this.openai.reset();
    this.microsoftStopped.clear();
  }

  disableMicrosoft(): void {
    this.microsoft.reset();
    this.microsoftStopped.clear();
  }

  private async microsoftRequest(
    consumer: string,
    settings: CaptionTranslationSettings,
    microsoftSettings: CaptionTranslationSettings,
    text: string
  ): Promise<TranslatedCaption> {
    if (!this.microsoftAllowed()) {
      throw new Error("Microsoft fallback is not authorized.");
    }
    if (this.microsoftStopped.has(consumer)) {
      const translated = await this.microsoft.retainedPreview(
        consumer,
        microsoftSettings,
        text,
        settings
      );
      if (translated === null) {
        throw new Error("Microsoft fallback is not authorized.");
      }
      return translated;
    }
    return await this.microsoft.requestCaption(
      consumer,
      microsoftSettings,
      text,
      {
        fallback: settings,
      }
    );
  }

  private syncMicrosoftPreviews(consumer: string): void {
    const pending = this.openai.untranslated(consumer);
    if (!pending) {
      this.microsoft.retainOnly(consumer, new Set());
      return;
    }
    const microsoftSettings = {
      ...pending.settings,
      provider: "microsoft" as const,
    };
    this.microsoft.retainOnly(
      consumer,
      new Set(
        pending.texts.map((text) =>
          TranslationQueue.keyFor(microsoftSettings, text)
        )
      )
    );
  }

  private stopMicrosoft(consumer: string): void {
    if (this.microsoftStopped.has(consumer)) {
      return;
    }
    this.microsoftStopped.add(consumer);
    this.syncMicrosoftPreviews(consumer);
  }
}
