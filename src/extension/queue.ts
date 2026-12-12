import { t } from '../shared/i18n';
import { translateCaptionBatch } from '../shared/api';
import type { TranslatedCaption } from '../shared/caption-translation';
import { latencySampleLimit, translationBatchLimit } from '../shared/tuning';
import {
  planPlayback,
  slackSeconds,
  typicalLatency,
  type PlaybackCue,
} from '../shared/playback-plan';
import { ProviderTimeoutError, RepeatedSourceError } from '../shared/provider-error';
import { wakeProviderRequests } from '../shared/provider/transport';
import { translationIdentity, type CaptionTranslationSettings } from '../shared/settings';
import type { TraceEvent } from '../shared/trace';
import { TranslationStore } from './translation-store';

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
  sent?: boolean;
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
  paused?: boolean;
  held?: boolean;
  stopped?: boolean;
  recovery?: boolean;
  checked?: boolean;
  synced?: boolean;
  time: number;
  rate: number;
}

export class TranslationQueue {
  private jobs = new Map<string, Job>();
  private consumers = new Map<string, Consumer>();
  private catchUp = new Map<string, { target: Set<string>; translated: boolean }>();
  private backoff: { until: number; error: Error } | undefined;
  private failed = new Map<string, Error>();
  private samples: number[] = [];
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private batches = 0;
  private usesPreview = false;

  constructor(
    private store = new TranslationStore(),
    private trace: (event: TraceEvent) => void = () => {},
    private fallbackAllowed: () => boolean = () => true,
    private onCaughtUp?: (consumer: string) => void,
    private onWindowSync?: (consumer: string) => void,
    private nextBatchId: () => number = () => ++this.batches,
  ) {}

  keyFor(settings: CaptionTranslationSettings, text: string): string {
    return this.key(settings, text);
  }

  private key(settings: CaptionTranslationSettings, text: string): string {
    return JSON.stringify([...translationIdentity(settings), text]);
  }

  async lookup(settings: CaptionTranslationSettings, text: string): Promise<string | null> {
    const key = this.key(settings, text);
    const pending = this.jobs.get(key)?.promise;
    const [cached] = await this.store.get([{ key }]);
    if (cached !== null) return cached.translation;
    const active = pending ?? this.jobs.get(key)?.promise;
    return active
      ? active.then(
          (item) => item.translation,
          () => null,
        )
      : null;
  }

  requestCaption(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    options?: { fallback?: CaptionTranslationSettings; onProviderTranslation?: () => void },
  ): Promise<TranslatedCaption> {
    if (options?.fallback && !this.fallbackAllowed()) return Promise.reject(this.cancelled());
    const key = this.key(settings, text);
    const state: Consumer = this.consumers.get(consumer) ?? {
      packs: [],
      snapshot: [],
      translated: new Set(),
      time: 0,
      rate: 1,
    };
    state.current = key;
    state.held = false;
    this.consumers.set(consumer, state);
    this.prune('keep');
    this.retainWindow();
    const failure = this.failed.get(key);
    if (failure) return Promise.reject(failure);
    const job = this.enqueue(key, settings, text, consumer, { fallback: options?.fallback });
    this.drain();
    const onProviderTranslation = options?.onProviderTranslation;
    if (!onProviderTranslation) return job.promise;
    return job.promise.then((result) => {
      if (job.ready && this.consumers.get(consumer) === state && state.current === key)
        onProviderTranslation();
      return result;
    });
  }

  request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    options?: { fallback?: CaptionTranslationSettings; onProviderTranslation?: () => void },
  ): Promise<string> {
    const result = this.requestCaption(consumer, settings, text, options).then(
      (item) => item.translation,
    );
    void result.catch(() => {});
    return result;
  }

  prefetchWindow(consumer: string): object | undefined {
    const state = this.consumers.get(consumer);
    return state?.snapshot.length ? state : undefined;
  }

  untranslated(
    consumer: string,
  ): { settings: CaptionTranslationSettings; texts: string[] } | undefined {
    const state = this.consumers.get(consumer);
    if (!state || state.held || !state.checked || !state.settings || !state.snapshot.length)
      return undefined;
    const texts = state.snapshot
      .filter(({ key }) => !state.translated.has(key))
      .map(({ cue }) => cue.text);
    return texts.length ? { settings: state.settings, texts } : undefined;
  }

  async retainedPreview(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    fallback: CaptionTranslationSettings,
  ): Promise<TranslatedCaption | null> {
    if (!this.fallbackAllowed()) return null;
    const state = this.consumers.get(consumer);
    if (!state?.stopped) return null;
    const key = this.key(settings, text);
    if (!state.snapshot.some((item) => item.key === key)) return null;
    const pending = this.jobs.get(key);
    if (pending?.sent) return pending.promise.catch(() => null);
    const [cached] = await this.store.get([{ key, primary: this.key(fallback, text) }], true);
    if (!this.fallbackAllowed() || cached === null) return null;
    return {
      translation: cached.translation,
      provider: cached.primary ? fallback.provider : settings.provider,
    };
  }

  retainOnly(consumer: string, keys: ReadonlySet<string>): void {
    const state = this.consumers.get(consumer);
    if (!state) return;
    const snapshot = state.snapshot.filter(({ key }) => keys.has(key));
    if (state.stopped && snapshot.length === state.snapshot.length) return;
    if (!snapshot.length) {
      this.consumers.delete(consumer);
    } else {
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
    }
    this.prune('keep');
    this.retainWindow();
    this.drain();
  }

  async prefetch(
    consumer: string,
    settings: CaptionTranslationSettings,
    cues: readonly PlaybackCue[],
    time = 0,
    rate = 1,
    options?: { fallback?: CaptionTranslationSettings },
  ): Promise<(string | null)[]> {
    if (!cues.length) {
      this.consumers.delete(consumer);
      this.catchUp.delete(consumer);
      this.prune('abort');
      this.retainWindow();
      this.drain();
      this.onWindowSync?.(consumer);
      return Promise.resolve([]);
    }
    const previous = this.consumers.get(consumer);
    const snapshot = cues.map((cue) => ({ key: this.key(settings, cue.text), cue }));
    const state: Consumer = {
      current: snapshot.some(
        ({ key, cue }) => cue.start <= time && time < cue.end && key === previous?.current,
      )
        ? previous?.current
        : undefined,
      packs: [],
      snapshot,
      translated: new Set(),
      settings,
      paused: previous?.paused,
      checked: false,
      time,
      rate,
    };
    this.consumers.set(consumer, state);
    this.prune('keep');
    this.retainWindow();
    const fallback = options?.fallback;
    const cached = await this.store.get(
      snapshot.map(({ key, cue }) => ({
        key,
        primary: fallback ? this.key(fallback, cue.text) : undefined,
      })),
    );
    if (this.consumers.get(consumer) !== state) return cues.map(() => null);
    state.checked = true;
    snapshot.forEach(({ key }, index) => {
      if (cached[index] !== null) state.translated.add(key);
    });
    const open = snapshot.filter(
      ({ key }, index) =>
        cached[index] === null && !this.failed.has(key) && !this.jobs.get(key)?.controller,
    );
    const planned = planPlayback({
      time,
      rate,
      cues: open.map(({ cue }) => cue),
      samples: this.samples,
    });
    const packs: Pack[] = planned.map((request) => ({
      id: `${consumer}:${request.cues[0].start}:${request.cues[0].text}`,
      keys: request.cues.map((cue) => this.key(settings, cue.text)),
      cues: request.cues,
    }));
    state.packs = packs;
    if (Date.now() >= (this.backoff?.until ?? 0))
      planned.forEach((request, index) => {
        const pack = packs[index];
        request.cues.forEach((cue, cueIndex) => {
          const key = pack.keys[cueIndex];
          if (this.failed.has(key)) return;
          if (options?.fallback && !this.fallbackAllowed()) return;
          const job = this.enqueue(key, settings, cue.text, consumer, {
            pack: pack.id,
            fallback: options?.fallback,
          });
          if (!job.controller) job.pack = pack.id;
        });
      });
    this.drain();
    this.checkCatchUp(consumer);
    this.onWindowSync?.(consumer);
    return Promise.all(
      snapshot.map(
        ({ key }, index) =>
          cached[index]?.translation ??
          this.jobs.get(key)?.promise.then(
            (item) => item.translation,
            () => null,
          ) ??
          null,
      ),
    );
  }

  hold(consumer: string, time: number): void {
    this.catchUp.delete(consumer);
    const state = this.consumers.get(consumer);
    if (!state) return;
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
        ({ key, cue }) => cue.start <= time && time < cue.end && this.jobs.get(key)?.sent,
      ),
    });
    this.prune('keep');
    this.retainWindow();
    this.drain();
  }

  release(consumers: readonly string[]): void {
    for (const consumer of consumers) {
      this.consumers.delete(consumer);
      this.catchUp.delete(consumer);
    }
    this.prune('abort');
    this.retainWindow();
    this.drain();
  }

  pause(consumer: string): void {
    const state = this.consumers.get(consumer);
    if (!state) return;
    state.paused = true;
    this.drain();
  }

  resume(consumer: string): void {
    const state = this.consumers.get(consumer);
    if (!state?.paused) return;
    state.paused = false;
    this.drain();
  }

  recoveryState(consumer: string, paused: boolean, synced: boolean): void {
    const state = this.consumers.get(consumer);
    if (!state?.recovery) return;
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
    valid: () => boolean = () => true,
  ): Promise<TranslatedCaption | null> {
    const key = this.key(settings, text);
    const previous = this.consumers.get(consumer);
    const state: Consumer =
      previous?.recovery && previous.current === key
        ? previous
        : {
            packs: [],
            snapshot: [],
            translated: new Set(),
            time: 0,
            rate: 1,
            paused,
            held: !synced,
            recovery: true,
          };
    state.paused = paused;
    state.synced = synced;
    state.held = true;
    state.checked = false;
    const cleaned = this.store.retainPreview(this.wanted());
    this.consumers.set(consumer, state);
    const includePreview = await cleaned;
    const [cached] = await this.store.get(
      [{ key, primary: this.key(fallback, text) }],
      includePreview,
    );
    if (this.consumers.get(consumer) !== state || !valid() || !this.fallbackAllowed()) return null;
    if (cached !== null)
      return {
        translation: cached.translation,
        provider: cached.primary ? fallback.provider : settings.provider,
      };
    if (!includePreview) return null;
    const failure = this.failed.get(key);
    if (failure) throw failure;
    state.current = key;
    state.checked = true;
    state.held = !state.synced;
    this.retainWindow();
    const job = this.enqueue(key, settings, text, consumer, { fallback, checked: true });
    job.observers.add(onStart);
    if (job.deadline) onStart(job.deadline);
    this.drain();
    try {
      return await job.promise;
    } finally {
      job.observers.delete(onStart);
    }
  }

  releaseRecovery(consumer: string): void {
    this.consumers.delete(consumer);
    this.prune('keep');
    this.retainWindow();
    this.drain();
  }

  cancelFallback(): void {
    const controllers = new Set<AbortController>();
    for (const [key, job] of this.jobs) {
      if (!job.fallback || job.sent) continue;
      this.jobs.delete(key);
      job.reject(this.cancelled());
      if (job.controller) controllers.add(job.controller);
    }
    for (const controller of controllers) controller.abort();
    this.drain();
  }

  private cancelled(): Error {
    return new Error(
      t('字幕已更新。', 'Subtitles have changed.', '字幕已更新。', '字幕が更新されました。'),
    );
  }

  reset(): void {
    this.consumers.clear();
    this.catchUp.clear();
    this.samples = [];
    this.prune('abort');
    this.backoff = undefined;
    this.failed.clear();
    if (this.usesPreview) void this.store.retainPreview(new Set());
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
  }

  private retainWindow(): void {
    const live = new Set<string>();
    for (const state of this.consumers.values()) {
      if (state.current) live.add(state.current);
      for (const { key } of state.snapshot) live.add(key);
    }
    for (const key of this.failed.keys()) if (!live.has(key)) this.failed.delete(key);
    if (this.usesPreview) void this.store.retainPreview(live);
  }

  private async remember(job: Job, translation: string): Promise<void> {
    if (job.fallback && !this.wanted().has(job.key)) return;
    await this.store.save({
      key: job.key,
      translation,
      provider: job.settings.provider,
      temporary: !!job.fallback,
    });
    if (job.fallback) await this.store.retainPreview(this.wanted());
  }

  private noteSample(ms: number): void {
    this.samples.push(ms);
    if (this.samples.length > latencySampleLimit * 4)
      this.samples.splice(0, this.samples.length - latencySampleLimit * 4);
  }

  private noteTranslated(key: string): void {
    if (!this.onCaughtUp && !this.onWindowSync) return;
    for (const [consumer, state] of this.consumers) {
      const inSnapshot = state.snapshot.some((item) => item.key === key);
      const entry = this.catchUp.get(consumer);
      const inTarget = entry?.target.has(key) ?? false;
      if (!inSnapshot && !inTarget) continue;
      if (inSnapshot) state.translated.add(key);
      if (entry) {
        entry.target.delete(key);
        if (!state.held) entry.translated = true;
      }
      this.checkCatchUp(consumer);
      if (state.checked && !state.held) this.onWindowSync?.(consumer);
    }
  }

  private checkCatchUp(consumer: string): void {
    if (!this.onCaughtUp) return;
    const state = this.consumers.get(consumer);
    if (!state || state.held || !state.checked || !state.snapshot.length) return;
    const remaining = state.snapshot.filter(({ key }) => !state.translated.has(key));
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
        return key !== undefined ? [key] : [];
      }),
    );
    const entry = this.catchUp.get(consumer);
    if (entry) {
      for (const key of entry.target) {
        const inSnapshot = state.snapshot.some((item) => item.key === key);
        if (state.translated.has(key) || (!inSnapshot && !this.jobs.has(key)))
          entry.target.delete(key);
      }
    }
    if ((!entry || (!entry.target.size && !entry.translated)) && neededKeys.length) {
      this.catchUp.set(consumer, {
        target: new Set(neededKeys),
        translated: entry?.translated ?? false,
      });
    }
    if (!state.translated.size) return;
    if (!needed.length) {
      this.onCaughtUp(consumer);
      return;
    }
    const current = this.catchUp.get(consumer);
    if (!current || !current.translated || current.target.size > 0) return;
    if (neededKeys.some((key) => this.failed.has(key))) return;
    const typical = typicalLatency(this.samples) / 1000;
    if (slackSeconds(needed[0].cues[0].start, state.time, state.rate) >= 2 * typical)
      this.onCaughtUp(consumer);
  }

  private enqueue(
    key: string,
    settings: CaptionTranslationSettings,
    text: string,
    consumer: string,
    options?: { pack?: string; fallback?: CaptionTranslationSettings; checked?: boolean },
  ): Job {
    const existing = this.jobs.get(key);
    if (existing) {
      if (!existing.controller) {
        if (options?.pack) {
          existing.pack = options.pack;
          existing.ready = true;
        }
      }
      return existing;
    }
    let resolve!: Job['resolve'], reject!: Job['reject'];
    const promise = new Promise<TranslatedCaption>((yes, no) => {
      resolve = yes;
      reject = no;
    });
    void promise.catch(() => {});
    const job: Job = {
      key,
      consumer,
      settings,
      text,
      ...(options?.pack ? { pack: options.pack } : {}),
      promise,
      resolve,
      reject,
      ready: !!options?.pack || !!options?.checked,
      fallback: options?.fallback,
      observers: new Set(),
    };
    this.jobs.set(key, job);
    this.usesPreview ||= !!options?.fallback;
    if (job.ready) return job;
    void this.store
      .get([{ key, primary: options?.fallback ? this.key(options.fallback, text) : undefined }])
      .then(([cached]) => {
        if (this.jobs.get(key) !== job || job.ready) return;
        if (cached !== null) {
          this.jobs.delete(key);
          job.resolve({
            translation: cached.translation,
            provider:
              cached.primary && options?.fallback ? options.fallback.provider : settings.provider,
          });
        } else if (this.backoff && Date.now() < this.backoff.until) {
          this.jobs.delete(key);
          job.reject(this.backoff.error);
        } else {
          job.ready = true;
        }
        this.drain();
      });
    return job;
  }

  private wanted(includeStopped = true): Set<string> {
    return new Set(
      [...this.consumers.values()]
        .filter((state) => includeStopped || !state.stopped)
        .flatMap((state) => [
          ...(state.current ? [state.current] : []),
          ...state.snapshot.map(({ key }) => key),
        ]),
    );
  }

  private prune(sent: 'keep' | 'abort'): void {
    const wanted = this.wanted(false);
    for (const [key, job] of this.jobs) {
      if (wanted.has(key) || (job.sent && sent === 'keep')) continue;
      this.jobs.delete(key);
      job.reject(
        new Error(
          t('字幕已更新。', 'Subtitles have changed.', '字幕已更新。', '字幕が更新されました。'),
        ),
      );
      if (job.batch?.some((other) => this.jobs.get(other.key) === other)) continue;
      job.controller?.abort();
    }
  }

  private inFlight(): number {
    const seen = new Set<AbortController>();
    for (const job of this.jobs.values())
      if (job.controller && !job.controller.signal.aborted) seen.add(job.controller);
    return seen.size;
  }

  private drain(): void {
    const consumers = [...this.consumers.values()].filter((state) => !state.paused && !state.held);
    const split = new Set<AbortController>();
    for (const job of this.jobs.values()) {
      const controller = job.controller;
      const batch = job.batch;
      if (!controller || job.sent || !batch || batch.length < 2 || split.has(controller)) continue;
      const recovering = consumers.filter((state) => state.recovery && state.current === job.key);
      if (!recovering.length) continue;
      if (
        consumers.some(
          (state) =>
            !state.recovery &&
            batch.some(
              (item) =>
                state.current === item.key || state.snapshot.some(({ key }) => key === item.key),
            ),
        )
      )
        continue;
      split.add(controller);
      for (const item of batch) {
        if (this.jobs.get(item.key) !== item || item.controller !== controller) continue;
        item.controller = undefined;
        item.batch = undefined;
        if (consumers.some((state) => state.recovery && state.current === item.key))
          item.pack = undefined;
      }
      controller.abort();
    }
    const ordered = consumers.flatMap((state) => (state.current ? [state.current] : []));
    for (const state of consumers) for (const pack of state.packs) ordered.push(...pack.keys);
    const waiting = [...new Set(ordered)].flatMap((key) => {
      const job = this.jobs.get(key);
      if (!job?.ready || job.controller) return [];
      return [job];
    });
    const now = Date.now();
    while (waiting.length && now >= (this.backoff?.until ?? 0)) {
      const first = waiting[0];
      const batch = !first.pack
        ? [first]
        : waiting.filter((job) => job.pack === first.pack).slice(0, translationBatchLimit);
      for (const job of batch) waiting.splice(waiting.indexOf(job), 1);
      this.run(batch);
    }
    this.scheduleSend(now, waiting.length > 0 || [...this.jobs.values()].some((job) => !job.sent));
    wakeProviderRequests();
  }

  private scheduleSend(now: number, waiting: boolean): void {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    if (!waiting) return;
    const delay = Math.max(0, (this.backoff?.until ?? 0) - now);
    if (delay === 0) return;
    this.sendTimer = setTimeout(() => {
      this.sendTimer = undefined;
      this.drain();
    }, delay);
  }

  private run(batch: Job[]): void {
    const controller = new AbortController();
    for (const job of batch) Object.assign(job, { controller, batch });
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
      pack?.cues.filter((_, index) => batch.some((job) => job.key === pack.keys[index])) ?? [];
    const start = cues.length ? Math.min(...cues.map((cue) => cue.start)) : time;
    const end = cues.length ? Math.max(...cues.map((cue) => cue.end)) : time;
    const slack = slackSeconds(start, time, rate);
    const predictedMs = typicalLatency(this.samples);
    const elapsed = () => Date.now() - (sentAt ?? created);
    const finish = (result: 'ok' | 'invalid' | 'timeout' | 'error' | 'aborted') => {
      if (result === 'ok' && sentAt !== undefined) {
        this.noteSample(elapsed());
        for (const consumer of this.consumers.keys()) this.checkCatchUp(consumer);
      }
      this.trace({ e: 'done', id, ms: elapsed(), result });
    };
    const reject = (failure: Error) => {
      const wanted = this.wanted();
      for (const job of batch) {
        if (this.jobs.get(job.key) !== job) continue;
        this.jobs.delete(job.key);
        if (wanted.has(job.key)) this.failed.set(job.key, failure);
        job.reject(failure);
      }
      this.drain();
    };
    this.trace({
      e: 'batch',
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
      if (controller.signal.aborted) return;
      if (delivered.has(index)) return;
      if (!delivered.size) {
        this.trace({ e: 'first', id, ms: elapsed() });
      }
      const job = batch[index];
      if (!job) return;
      delivered.add(index);
      void this.remember(job, translation).then(() => {
        if (this.jobs.get(job.key) !== job) return;
        this.jobs.delete(job.key);
        job.resolve({ translation, provider: job.settings.provider });
        this.noteTranslated(job.key);
        this.drain();
      });
    };
    const work = translateCaptionBatch(
      first.settings,
      batch.map((job) => job.text),
      controller.signal,
      deliver,
      {
        canSend: () => {
          const current = batch.filter(
            (job) => this.jobs.get(job.key) === job && job.controller === controller,
          );
          if (controller.signal.aborted || !current.length) return false;
          if (current.some((job) => job.sent)) return true;
          if (this.backoff && Date.now() < this.backoff.until) return false;
          const live = [...this.consumers.values()].some(
            (item) =>
              !item.paused &&
              !item.held &&
              (!item.recovery || batch.length === 1) &&
              current.some(
                (job) =>
                  item.current === job.key || item.snapshot.some(({ key }) => key === job.key),
              ),
          );
          if (live) {
            current.forEach((job) => {
              job.sent = true;
            });
            sentAt = Date.now();
            this.trace({ e: 'sent', id });
          }
          return live;
        },
        priority: () => {
          const consumers = [...this.consumers.values()].filter((item) => !item.paused);
          if (consumers.some((item) => batch.some((job) => job.key === item.current))) return 0;
          return 1;
        },
        onStart: (signal) => {
          for (const job of batch) {
            job.deadline = signal;
            for (const observer of job.observers) observer(signal);
          }
        },
      },
    );
    void work.then(
      (results) => {
        if (controller.signal.aborted) return finish('aborted');
        finish(results ? 'ok' : 'invalid');
        if (!results) {
          reject(
            new Error(
              t(
                'Provider 回复非法信息流，无法翻译',
                'Provider returned an invalid response stream. Unable to translate.',
                'Provider 回傳無效的資料串流，無法翻譯',
                'Provider から無効なレスポンスストリームが返されたため、翻訳できません',
              ),
            ),
          );
          return;
        }
        results.forEach((translation, index) => deliver(index, translation));
        this.drain();
      },
      (error) => {
        if (controller.signal.aborted) return finish('aborted');
        if (error instanceof RepeatedSourceError) {
          finish('invalid');
          reject(error);
          return;
        }
        const failure =
          error instanceof Error
            ? error
            : new Error(
                t('翻译失败。', 'Translation failed.', '翻譯失敗。', '翻訳に失敗しました。'),
              );
        const timedOut = failure instanceof ProviderTimeoutError;
        finish(timedOut ? 'timeout' : 'error');
        if (!timedOut) {
          this.backoff = { until: Date.now() + 15000, error: failure };
        }
        reject(failure);
      },
    );
  }
}

export class HybridTranslationQueue {
  private readonly microsoft: TranslationQueue;
  private readonly openai: TranslationQueue;
  private readonly microsoftStopped = new Set<string>();
  private batches = 0;

  constructor(
    store = new TranslationStore(),
    trace: (event: TraceEvent) => void = () => {},
    private readonly microsoftAllowed: () => boolean = () => true,
  ) {
    const nextBatchId = () => ++this.batches;
    this.microsoft = new TranslationQueue(
      store,
      trace,
      microsoftAllowed,
      undefined,
      undefined,
      nextBatchId,
    );
    this.openai = new TranslationQueue(
      store,
      trace,
      () => true,
      (consumer) => this.stopMicrosoft(consumer),
      (consumer) => {
        if (this.microsoftStopped.has(consumer)) this.syncMicrosoftPreviews(consumer);
      },
      nextBatchId,
    );
  }

  async lookup(
    settings: CaptionTranslationSettings,
    text: string,
  ): Promise<TranslatedCaption | null> {
    const queue = settings.provider === 'microsoft' ? this.microsoft : this.openai;
    const translation = await queue.lookup(settings, text);
    return translation === null ? null : { translation, provider: settings.provider };
  }

  recover(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    paused: boolean,
    synced: boolean,
    onStart: (signal: AbortSignal) => void,
    valid: () => boolean = () => true,
  ): Promise<TranslatedCaption | null> {
    if (settings.provider !== 'openai' || !this.microsoftAllowed()) return Promise.resolve(null);
    return this.microsoft.recover(
      consumer,
      { ...settings, provider: 'microsoft' },
      text,
      settings,
      paused,
      synced,
      onStart,
      valid,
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

  prepare(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
  ): Promise<TranslatedCaption> {
    const queue = settings.provider === 'microsoft' ? this.microsoft : this.openai;
    return queue.requestCaption(consumer, settings, text);
  }

  request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
  ): Promise<TranslatedCaption> {
    if (settings.provider === 'microsoft')
      return this.microsoft.requestCaption(consumer, settings, text);
    const microsoftSettings = { ...settings, provider: 'microsoft' as const };
    const openai = this.openai.requestCaption(consumer, settings, text, {
      onProviderTranslation: () => {
        if (!this.openai.prefetchWindow(consumer)) this.stopMicrosoft(consumer);
      },
    });
    const microsoft = !this.microsoftAllowed()
      ? Promise.reject(new Error('Microsoft fallback is not authorized.'))
      : this.microsoftStopped.has(consumer)
        ? this.microsoft
            .retainedPreview(consumer, microsoftSettings, text, settings)
            .then((translated) => {
              if (translated === null) throw new Error('Microsoft fallback is not authorized.');
              return translated;
            })
        : this.microsoft.requestCaption(consumer, microsoftSettings, text, { fallback: settings });
    return firstTranslation(openai, microsoft);
  }

  prefetch(
    consumer: string,
    settings: CaptionTranslationSettings,
    cues: readonly PlaybackCue[],
    time = 0,
    rate = 1,
  ): Promise<(string | null)[]> {
    if (settings.provider === 'microsoft')
      return this.microsoft.prefetch(consumer, settings, cues, time, rate);
    const microsoftSettings = { ...settings, provider: 'microsoft' as const };
    const openai = this.openai.prefetch(consumer, settings, cues, time, rate);
    const microsoft =
      !cues.length || !this.microsoftAllowed() || this.microsoftStopped.has(consumer)
        ? Promise.resolve<(string | null)[]>([])
        : this.microsoft.prefetch(consumer, microsoftSettings, cues, time, rate, {
            fallback: settings,
          });
    return Promise.all([openai, microsoft]).then(([openaiResults, microsoftResults]) =>
      cues.map((_, index) => openaiResults[index] ?? microsoftResults[index] ?? null),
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
    for (const consumer of consumers) this.microsoftStopped.delete(consumer);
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

  private syncMicrosoftPreviews(consumer: string): void {
    const pending = this.openai.untranslated(consumer);
    if (!pending) {
      this.microsoft.retainOnly(consumer, new Set());
      return;
    }
    const microsoftSettings = { ...pending.settings, provider: 'microsoft' as const };
    this.microsoft.retainOnly(
      consumer,
      new Set(pending.texts.map((text) => this.microsoft.keyFor(microsoftSettings, text))),
    );
  }

  private stopMicrosoft(consumer: string): void {
    if (this.microsoftStopped.has(consumer)) return;
    this.microsoftStopped.add(consumer);
    this.syncMicrosoftPreviews(consumer);
  }
}

function firstTranslation<T>(first: Promise<T>, second: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    let rejected = 0;
    let firstError: unknown;
    const settle = (promise: Promise<T>, remember: (error: unknown) => void) =>
      promise.then(resolve, (error) => {
        remember(error);
        rejected += 1;
        if (rejected === 2) reject(firstError ?? error);
      });
    settle(first, (error) => {
      firstError = error;
    });
    settle(second, () => {});
  });
}
