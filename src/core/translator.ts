import { readTranslatedCaption } from "../shared/caption-translation";
import { t } from "../shared/i18n";
import type { Language } from "../shared/languages";
import type { PageStatus } from "../shared/messages";
import type { PlaybackCue } from "../shared/playback-plan";
import { failureOf } from "../shared/provider-error";
import type { TranslateFailure } from "../shared/provider-error";
import { RECOVERY_PORT, recoveryEvent } from "../shared/recovery";
import type { ProviderKind } from "../shared/settings";
import type { ViewState } from "../shared/trace";
import { loadingDelayMs, planRefreshSeconds } from "../shared/tuning";
import type { ExtensionConnection } from "./connection";
import type { CaptionView, SubtitleOverlay, TranslationLine } from "./overlay";

export interface CaptionFrame {
  readonly text: string;
  readonly cacheOnly: boolean;
  readonly debounce: number;
  readonly captionLanguage: Language;
  readonly pageTitle: string;
}

interface Request {
  readonly cacheOnly: boolean;
}

interface Caption {
  readonly text: string;
  readonly identity: string;
  since: number;
  line: TranslationLine;
  provider: ProviderKind | null;
  request: Request | null;
  checked: boolean;
  playedMs: number;
  sampledAt: number;
  wasPlaying: boolean;
  recoveryTried: boolean;
  supplement: { port: chrome.runtime.Port; sent: boolean } | null;
  failure: TranslateFailure | null;
}

const VIEW_STATES: Record<TranslationLine["kind"], ViewState> = {
  none: "empty",
  loading: "loading",
  ready: "ready",
  failed: "error",
  timedOut: "timeout",
  repeated: "empty",
  "unsupported-language": "error",
};

const failedLine = (failure: TranslateFailure): TranslationLine => {
  switch (failure.kind) {
    case "timeout": {
      return { kind: "timedOut" };
    }
    case "copied-source": {
      return { kind: "repeated" };
    }
    case "unsupported-language": {
      return { kind: "unsupported-language" };
    }
    case "http":
    case "error": {
      return { kind: "failed", message: failure.message };
    }
    default: {
      const _exhaustive: never = failure;
      return _exhaustive;
    }
  }
};

const captionView = (
  caption: Caption | null,
  translationOnly: boolean
): CaptionView => {
  if (!caption) {
    return { original: "", line: { kind: "none" } };
  }
  const { line } = caption;
  if (line.kind === "repeated") {
    return { original: caption.text, line: { kind: "none" } };
  }
  const withSource = !translationOnly && line.kind === "ready";
  return { original: withSource ? caption.text : "", line };
};

export class CaptionTranslator {
  private caption: Caption | null = null;
  private windowKey = "";
  private holdKey = "";
  private preparedKey = "";
  private active = false;
  private paused = false;
  private hasPlayed = false;
  private resumed: Caption | null = null;
  private playback: {
    desired: boolean;
    confirmed: boolean | undefined;
    sending: boolean;
  } = {
    desired: false,
    confirmed: false,
    sending: false,
  };

  private readonly connection: ExtensionConnection;
  private readonly overlay: SubtitleOverlay;
  private readonly changed: () => void;
  private readonly translationOnly: () => boolean;
  private readonly targetLanguage: () => string;
  private readonly recoverySettings: () => {
    provider: string;
    translationRevision: string;
  };

  constructor(
    connection: ExtensionConnection,
    overlay: SubtitleOverlay,
    changed: () => void,
    translationOnly: () => boolean,
    targetLanguage: () => string,
    recoverySettings: () => {
      provider: string;
      translationRevision: string;
    } = () => ({
      provider: "microsoft",
      translationRevision: "",
    })
  ) {
    this.connection = connection;
    this.overlay = overlay;
    this.changed = changed;
    this.translationOnly = translationOnly;
    this.targetLanguage = targetLanguage;
    this.recoverySettings = recoverySettings;
  }

  get state(): ViewState {
    return VIEW_STATES[this.caption?.line.kind ?? "none"];
  }

  get provider(): ProviderKind | null {
    return this.caption?.line.kind === "ready" ? this.caption.provider : null;
  }

  get pageStatus(): PageStatus {
    const kind = this.caption?.line.kind ?? "none";
    switch (kind) {
      case "none": {
        return "waiting";
      }
      case "loading": {
        return "loading";
      }
      case "ready": {
        return this.translationOnly() ? "translation-only" : "bilingual";
      }
      case "repeated": {
        return "original";
      }
      case "unsupported-language": {
        return "unsupported-language";
      }
      case "failed":
      case "timedOut": {
        return "error";
      }
      default: {
        const exhaustive: never = kind;
        return exhaustive;
      }
    }
  }

  hasTranslation(text: string): boolean {
    return this.caption?.text === text && this.caption.line.kind === "ready";
  }

  cancel(): void {
    this.closeSupplement();
    const { caption } = this;
    if (!caption) {
      return;
    }
    if (caption.line.kind === "loading") {
      caption.line = { kind: "none" };
    }
    if (caption.request) {
      caption.request = null;
      caption.checked = false;
    }
    this.render();
  }

  clear(): void {
    this.closeSupplement();
    this.caption = null;
    this.resumed = null;
    this.render();
  }

  reset(): void {
    this.closeSupplement();
    this.caption = null;
    this.playback = { desired: false, confirmed: false, sending: false };
    this.windowKey = "";
    this.holdKey = "";
    this.preparedKey = "";
    this.active = false;
    this.paused = false;
    this.hasPlayed = false;
    this.resumed = null;
  }

  show(frame: CaptionFrame): void {
    const identity = JSON.stringify([
      frame.text,
      frame.captionLanguage,
      frame.pageTitle,
    ]);
    if (identity !== this.caption?.identity) {
      this.closeSupplement();
      this.caption = {
        text: frame.text,
        identity,
        since: Date.now(),
        line: { kind: "none" },
        provider: null,
        request: null,
        checked: false,
        playedMs: 0,
        sampledAt: Date.now(),
        wasPlaying: !frame.cacheOnly,
        recoveryTried: false,
        supplement: null,
        failure: null,
      };
    }
    if (this.resumed === this.caption && !frame.cacheOnly) {
      this.openSupplement(this.caption, frame);
    }
    this.resumed = null;
    this.update(this.caption, frame);
    this.render();
  }

  unsupportedLanguage(): void {
    this.release();
    this.caption = {
      text: "",
      identity: "",
      since: Date.now(),
      line: { kind: "unsupported-language" },
      provider: null,
      request: null,
      checked: true,
      playedMs: 0,
      sampledAt: Date.now(),
      wasPlaying: !this.paused,
      recoveryTried: true,
      supplement: null,
      failure: null,
    };
    this.render();
  }

  notePlayback(paused: boolean): void {
    const now = Date.now();
    const { caption } = this;
    if (caption) {
      if (
        caption.wasPlaying &&
        (caption.line.kind === "none" || caption.line.kind === "loading")
      ) {
        caption.playedMs += Math.max(0, now - caption.sampledAt);
      }
      caption.sampledAt = now;
      caption.wasPlaying = !paused;
    }
    if (this.hasPlayed && this.paused && !paused) {
      this.resumed = caption;
    }
    this.hasPlayed ||= !paused;
    const changed = this.paused !== paused;
    this.paused = paused;
    if (changed && caption?.supplement) {
      try {
        const { port } = caption.supplement;
        port.postMessage({ type: "state", paused });
      } catch {
        this.closeSupplement();
      }
    }
    if (paused && !this.active) {
      return;
    }
    const { playback } = this;
    playback.desired = paused;
    if (playback.sending || playback.confirmed === paused) {
      return;
    }
    playback.sending = true;
    playback.confirmed = undefined;
    void this.syncPlaybackState(playback, paused);
  }

  private async syncPlaybackState(
    playback: {
      desired: boolean;
      confirmed: boolean | undefined;
      sending: boolean;
    },
    paused: boolean
  ): Promise<void> {
    try {
      const response = await this.connection.sendMessage({
        type: paused ? "prefetch-pause" : "prefetch-resume",
      });
      if (response?.ok === true) {
        playback.confirmed = paused;
      }
    } catch {
      // Ignore transient playback sync errors.
    } finally {
      if (this.playback === playback) {
        playback.sending = false;
        if (playback.desired !== paused) {
          this.notePlayback(playback.desired);
        }
      }
    }
  }

  plan(
    time: number,
    rate: number,
    cues: readonly PlaybackCue[],
    captionLanguage: Language,
    pageTitle: string
  ): void {
    if (captionLanguage === this.targetLanguage()) {
      this.release();
      return;
    }
    const key = JSON.stringify(
      cues.length
        ? [
            Math.floor(time / planRefreshSeconds) * planRefreshSeconds,
            rate,
            cues,
            captionLanguage,
            pageTitle,
          ]
        : [rate, cues, captionLanguage, pageTitle]
    );
    if (key === this.windowKey) {
      return;
    }
    this.windowKey = key;
    this.holdKey = "";
    this.active = cues.length > 0;
    void this.connection
      .sendMessage({
        type: "prefetch",
        time,
        rate,
        cues,
        captionLanguage,
        pageTitle,
      })
      .catch(() => {
        // Ignore transient prefetch errors.
      });
  }

  prepare(text: string, captionLanguage: Language, pageTitle: string): void {
    if (captionLanguage === this.targetLanguage()) {
      return;
    }
    const key = JSON.stringify([text, captionLanguage, pageTitle]);
    if (key === this.preparedKey) {
      return;
    }
    this.preparedKey = key;
    this.active = true;
    void this.connection
      .sendMessage({
        type: "translate",
        text,
        captionLanguage,
        pageTitle,
        landing: true,
      })
      .catch(() => {
        // Ignore transient landing request errors.
      });
  }

  hold(time: number): void {
    this.preparedKey = "";
    const key = String(time);
    if (key === this.holdKey) {
      return;
    }
    this.holdKey = key;
    this.windowKey = "";
    this.active = true;
    void this.connection
      .sendMessage({ type: "prefetch-hold", time })
      .catch(() => {
        // Ignore transient hold errors.
      });
  }

  release(): void {
    this.closeSupplement();
    this.resumed = null;
    if (!this.active) {
      return;
    }
    this.active = false;
    this.windowKey = "";
    this.holdKey = "";
    void this.connection
      .sendMessage({
        type: "prefetch",
        time: 0,
        rate: 1,
        cues: [],
        captionLanguage: null,
        pageTitle: "",
      })
      .catch(() => {
        // Ignore transient release errors.
      });
  }

  private render(): void {
    this.overlay.render(captionView(this.caption, this.translationOnly()));
  }

  private update(caption: Caption, frame: CaptionFrame): void {
    const { line } = caption;
    if (line.kind !== "none" && line.kind !== "loading") {
      return;
    }
    if (frame.captionLanguage === this.targetLanguage()) {
      caption.line = { kind: "repeated" };
      return;
    }
    const pending = caption.request !== null;
    if (caption.failure) {
      if (!frame.cacheOnly && caption.playedMs >= loadingDelayMs) {
        caption.line = { kind: "loading" };
      }
      return;
    }
    if (frame.cacheOnly && (caption.checked || pending)) {
      return;
    }
    const waited = Date.now() - caption.since;
    if (pending || waited < frame.debounce) {
      if (!frame.cacheOnly && caption.playedMs >= loadingDelayMs) {
        caption.line = { kind: "loading" };
      }
      return;
    }
    this.request(caption, frame);
  }

  private request(caption: Caption, frame: CaptionFrame): void {
    const { cacheOnly } = frame;
    const request: Request = { cacheOnly };
    caption.request = request;
    if (cacheOnly) {
      caption.checked = true;
    } else {
      this.active = true;
      if (caption.playedMs >= loadingDelayMs) {
        caption.line = { kind: "loading" };
      }
    }
    void this.executeRequest(caption, frame, request);
  }

  private async executeRequest(
    caption: Caption,
    frame: CaptionFrame,
    request: Request
  ): Promise<void> {
    const { cacheOnly, captionLanguage, pageTitle } = frame;
    const current = () =>
      this.caption === caption && caption.request === request;
    try {
      const response = await this.connection.sendMessage({
        type: "translate",
        text: caption.text,
        captionLanguage,
        pageTitle,
        ...(cacheOnly ? { cacheOnly: true } : {}),
      });
      if (!current()) {
        return;
      }
      caption.request = null;
      if (response?.ok === true && cacheOnly && response.data === null) {
        return;
      }
      const translated =
        response?.ok === true ? readTranslatedCaption(response.data) : null;
      if (caption.line.kind !== "none" && caption.line.kind !== "loading") {
        return;
      }
      if (translated === null) {
        this.fail(
          caption,
          response?.ok === false
            ? response.failure
            : {
                kind: "error",
                message: t(
                  "翻译未完成，请检查扩展配置。",
                  "Translation incomplete. Check your extension settings.",
                  "翻譯未完成，請檢查擴充功能設定。",
                  "翻訳が完了しませんでした。拡張機能の設定を確認してください。"
                ),
              }
        );
      } else {
        caption.line = { kind: "ready", translation: translated.translation };
        caption.provider = translated.provider;
        this.closeSupplement();
      }
    } catch (error: unknown) {
      if (!current()) {
        return;
      }
      caption.request = null;
      this.fail(
        caption,
        failureOf(
          error,
          t(
            "翻译失败，请检查配置。",
            "Translation failed. Check your settings.",
            "翻譯失敗，請檢查設定。",
            "翻訳に失敗しました。設定を確認してください。"
          )
        )
      );
    } finally {
      this.changed();
    }
  }

  private fail(caption: Caption, failure: TranslateFailure): void {
    if (
      this.caption !== caption ||
      (caption.line.kind !== "none" && caption.line.kind !== "loading")
    ) {
      return;
    }
    caption.failure = failure;
    if (caption.supplement?.sent === true) {
      return;
    }
    this.closeSupplement();
    caption.line = failedLine(failure);
  }

  private closeSupplement(): void {
    const { caption } = this;
    const supplement = caption?.supplement;
    if (!caption || !supplement) {
      return;
    }
    caption.supplement = null;
    try {
      supplement.port.disconnect();
    } catch {
      // Ignore already-disconnected ports.
    }
    if (
      caption.failure &&
      (caption.line.kind === "none" || caption.line.kind === "loading")
    ) {
      caption.line = failedLine(caption.failure);
    }
  }

  private openSupplement(caption: Caption, frame: CaptionFrame): void {
    const settings = this.recoverySettings();
    if (
      caption.recoveryTried ||
      settings.provider !== "openai" ||
      (caption.line.kind !== "none" && caption.line.kind !== "loading")
    ) {
      return;
    }
    caption.recoveryTried = true;
    try {
      const port = this.connection.connect(
        RECOVERY_PORT +
          JSON.stringify({
            type: "translate",
            text: caption.text,
            captionLanguage: frame.captionLanguage,
            pageTitle: frame.pageTitle,
            revision: settings.translationRevision,
            paused: frame.cacheOnly,
          })
      );
      const supplement = { port, sent: false };
      caption.supplement = supplement;
      port.onDisconnect.addListener(() => {
        if (this.caption !== caption || caption.supplement !== supplement) {
          return;
        }
        this.closeSupplement();
        this.changed();
      });
      port.onMessage.addListener((value: unknown) => {
        if (this.caption !== caption || caption.supplement !== supplement) {
          return;
        }
        const event = recoveryEvent(value);
        if (!event) {
          return;
        }
        if (event.type === "sync") {
          try {
            port.postMessage({ type: "sync-state", paused: this.paused });
          } catch {
            this.closeSupplement();
          }
        } else if (event.type === "sent") {
          supplement.sent = true;
        } else {
          if (
            event.type === "translation" &&
            (caption.line.kind === "none" || caption.line.kind === "loading")
          ) {
            caption.line = { kind: "ready", translation: event.translation };
            caption.provider = event.provider;
          }
          this.closeSupplement();
        }
        this.changed();
      });
    } catch {
      // Ignore supplement connection failures.
    }
  }
}
