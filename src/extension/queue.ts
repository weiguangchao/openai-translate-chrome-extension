import { t } from '../shared/i18n';
import { translateCaptionBatch } from '../shared/api';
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
  promise: Promise<string>;
  resolve: (value: string) => void;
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
  paused?: boolean;
  held?: boolean;
  recovery?: boolean;
  checked?: boolean;
  synced?: boolean;
  time: number;
  rate: number;
}

export class TranslationQueue {
  private jobs = new Map<string, Job>();
  private consumers = new Map<string, Consumer>();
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
  ) {}

  private key(settings: CaptionTranslationSettings, text: string): string {
    return JSON.stringify([...translationIdentity(settings), text]);
  }

  async lookup(settings: CaptionTranslationSettings, text: string): Promise<string | null> {
    const key = this.key(settings, text);
    const pending = this.jobs.get(key)?.promise;
    const [translation] = await this.store.get([{ key }]);
    return (
      translation ??
      pending?.catch(() => null) ??
      this.jobs.get(key)?.promise.catch(() => null) ??
      null
    );
  }

  request(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    options?: { fallback?: CaptionTranslationSettings; onProviderTranslation?: () => void },
  ): Promise<string> {
    if (options?.fallback && !this.fallbackAllowed()) return Promise.reject(this.cancelled());
    const key = this.key(settings, text);
    const state: Consumer = this.consumers.get(consumer) ?? {
      packs: [],
      snapshot: [],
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
    return job.promise.then((translation) => {
      if (job.ready && this.consumers.get(consumer) === state && state.current === key)
        onProviderTranslation();
      return translation;
    });
  }

  prefetchWindow(consumer: string): object | undefined {
    const state = this.consumers.get(consumer);
    return state?.snapshot.length ? state : undefined;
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
      this.prune('abort');
      this.retainWindow();
      this.drain();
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
      paused: previous?.paused,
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
    return Promise.all(
      snapshot.map(
        ({ key }, index) => cached[index] ?? this.jobs.get(key)?.promise.catch(() => null) ?? null,
      ),
    );
  }

  hold(consumer: string, time: number): void {
    const state = this.consumers.get(consumer);
    if (!state) return;
    this.consumers.set(consumer, {
      ...state,
      time,
      current: undefined,
      held: true,
      packs: [],
      snapshot: state.snapshot.filter(
        ({ key, cue }) => cue.start <= time && time < cue.end && this.jobs.get(key)?.sent,
      ),
    });
    this.prune('keep');
    this.retainWindow();
    this.drain();
  }

  release(consumers: readonly string[]): void {
    for (const consumer of consumers) this.consumers.delete(consumer);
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
  ): Promise<string | null> {
    const key = this.key(settings, text);
    const previous = this.consumers.get(consumer);
    const state: Consumer =
      previous?.recovery && previous.current === key
        ? previous
        : {
            packs: [],
            snapshot: [],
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
    const [translation] = await this.store.get(
      [{ key, primary: this.key(fallback, text) }],
      includePreview,
    );
    if (this.consumers.get(consumer) !== state || !valid() || !this.fallbackAllowed()) return null;
    if (translation !== null) return translation;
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
    const promise = new Promise<string>((yes, no) => {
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
      .then(([translation]) => {
        if (this.jobs.get(key) !== job || job.ready) return;
        if (translation !== null) {
          this.jobs.delete(key);
          job.resolve(translation);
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

  private wanted(): Set<string> {
    return new Set(
      [...this.consumers.values()].flatMap((state) => [
        ...(state.current ? [state.current] : []),
        ...state.snapshot.map(({ key }) => key),
      ]),
    );
  }

  private prune(sent: 'keep' | 'abort'): void {
    const wanted = this.wanted();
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
    const id = ++this.batches;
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
      if (result === 'ok' && sentAt !== undefined) this.noteSample(elapsed());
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
        job.resolve(translation);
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

  constructor(
    store = new TranslationStore(),
    trace: (event: TraceEvent) => void = () => {},
    private readonly microsoftAllowed: () => boolean = () => true,
  ) {
    this.microsoft = new TranslationQueue(store, trace, microsoftAllowed);
    this.openai = new TranslationQueue(store, trace);
  }

  lookup(settings: CaptionTranslationSettings, text: string): Promise<string | null> {
    const queue = settings.provider === 'microsoft' ? this.microsoft : this.openai;
    return queue.lookup(settings, text);
  }

  recover(
    consumer: string,
    settings: CaptionTranslationSettings,
    text: string,
    paused: boolean,
    synced: boolean,
    onStart: (signal: AbortSignal) => void,
    valid: () => boolean = () => true,
  ): Promise<string | null> {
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

  prepare(consumer: string, settings: CaptionTranslationSettings, text: string): Promise<string> {
    const queue = settings.provider === 'microsoft' ? this.microsoft : this.openai;
    return queue.request(consumer, settings, text);
  }

  request(consumer: string, settings: CaptionTranslationSettings, text: string): Promise<string> {
    if (settings.provider === 'microsoft') return this.microsoft.request(consumer, settings, text);
    const microsoftSettings = { ...settings, provider: 'microsoft' as const };
    const openai = this.openai.request(consumer, settings, text, {
      onProviderTranslation: () => {
        if (!this.openai.prefetchWindow(consumer)) this.stopMicrosoft(consumer);
      },
    });
    const microsoft =
      this.microsoftAllowed() && !this.microsoftStopped.has(consumer)
        ? this.microsoft.request(consumer, microsoftSettings, text, { fallback: settings })
        : Promise.reject(new Error('Microsoft fallback is not authorized.'));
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
    const window = this.openai.prefetchWindow(consumer);
    const microsoft =
      !cues.length || !this.microsoftAllowed() || this.microsoftStopped.has(consumer)
        ? Promise.resolve<(string | null)[]>([])
        : this.microsoft.prefetch(consumer, microsoftSettings, cues, time, rate, {
            fallback: settings,
          });
    return Promise.all([openai, microsoft]).then(([openaiResults, microsoftResults]) => {
      if (
        window &&
        this.openai.prefetchWindow(consumer) === window &&
        openaiResults.length &&
        openaiResults.every((translation) => translation !== null)
      )
        this.stopMicrosoft(consumer);
      return cues.map((_, index) => openaiResults[index] ?? microsoftResults[index] ?? null);
    });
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

  private stopMicrosoft(consumer: string): void {
    if (this.microsoftStopped.has(consumer)) return;
    this.microsoftStopped.add(consumer);
    this.microsoft.hold(consumer, 0);
  }
}

function firstTranslation(first: Promise<string>, second: Promise<string>): Promise<string> {
  return new Promise((resolve, reject) => {
    let rejected = 0;
    let firstError: unknown;
    const settle = (promise: Promise<string>, remember: (error: unknown) => void) =>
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
