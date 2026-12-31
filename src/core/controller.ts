import type { Language } from "../shared/languages";
import { supportedLanguage } from "../shared/languages";
import type { PageStatus } from "../shared/messages";
import { classifySettingsChange } from "../shared/settings";
import type { PublicSettings } from "../shared/settings";
import type { SourceFailure, SourceMode } from "./bridge/protocol";
import { ExtensionConnection } from "./connection";
import { visible } from "./dom";
import { selectedTrack } from "./native";
import { SubtitleOverlay } from "./overlay";
import type {
  CaptionSource,
  LiveCaption,
  Platform,
  PlatformFactory,
} from "./platform";
import { PlayerLogo } from "./player-logo";
import { captionAt, playbackCues, timedCaptions } from "./timeline";
import type { TimedCaption } from "./timeline";
import { TraceReporter } from "./trace";
import type { TraceCaption } from "./trace";
import { CaptionTranslator } from "./translator";

const STYLE = `
video.subline-native::cue { color: transparent !important; background: transparent !important; text-shadow: none !important; }
video.subline-native::-webkit-media-text-track-container { opacity: 0 !important; }
.subline-player [data-subline-caption] { opacity: 0 !important; pointer-events: none !important; }
`;
const MEDIA_EVENTS = [
  "play",
  "pause",
  "loadedmetadata",
  "timeupdate",
  "seeking",
  "seeked",
  "ratechange",
  "emptied",
];

const playerFor = (
  video: HTMLVideoElement,
  platform: Platform
): HTMLElement | null => {
  const fullscreen = document.fullscreenElement;
  if (fullscreen === video) {
    return null;
  }
  if (
    fullscreen instanceof HTMLElement &&
    fullscreen !== document.documentElement &&
    fullscreen !== document.body &&
    fullscreen.contains(video)
  ) {
    return fullscreen;
  }
  return platform.findPlayer(video);
};

const currentCaption = (
  source: CaptionSource,
  timelineText: string
): LiveCaption => {
  if (source.kind === "timeline") {
    return { text: timelineText, layers: source.layers(), nativeTrack: true };
  }
  if (source.kind === "live") {
    return source.read();
  }
  return { text: "", layers: [], nativeTrack: true };
};

export class CaptionController {
  private settings: PublicSettings;
  private readonly connection: ExtensionConnection;
  private readonly platform: Platform;
  private readonly overlay = new SubtitleOverlay();
  private readonly logo = new PlayerLogo();
  private readonly translator: CaptionTranslator;
  private readonly trace: TraceReporter;
  private shown: TraceCaption | null = null;
  private readonly style: HTMLStyleElement;
  private readonly interval: ReturnType<typeof setInterval>;
  private video: HTMLVideoElement | null = null;
  private pageVideo: string;
  private mode: SourceMode | null = null;
  private source = "";
  private sourceFailure: SourceFailure | undefined;
  private nativeTrack: TextTrack | undefined;
  private destroyed = false;
  private readonly onMediaChange = (event: Event) => {
    if (event.type === "seeking") {
      this.translator.hold(this.video?.currentTime ?? 0);
      this.translator.cancel();
    }
    const completedSeek = event.type === "seeked";
    if (completedSeek) {
      this.translator.cancel();
    }
    this.tick(completedSeek);
  };

  private readonly onStatus: ((status: PageStatus) => void) | undefined;

  constructor(
    createPlatform: PlatformFactory,
    settings: PublicSettings,
    connection?: ExtensionConnection,
    onStatus?: (status: PageStatus) => void
  ) {
    this.onStatus = onStatus;
    this.settings = settings;
    this.connection =
      connection ??
      new ExtensionConnection(() => {
        this.destroy();
      });
    this.platform = createPlatform(() => {
      this.tick();
    });
    this.pageVideo = this.platform.videoId();
    this.translator = new CaptionTranslator(
      this.connection,
      this.overlay,
      () => {
        this.tick();
      },
      () => this.settings.translationOnly,
      () => this.settings.targetLanguage
    );
    this.trace = new TraceReporter(
      (message) => {
        void this.connection.sendMessage(message).catch(() => {
          // Ignore trace delivery failures.
        });
      },
      () => chrome.runtime.id
    );
    this.style = document.createElement("style");
    this.style.textContent = STYLE + this.platform.style;
    document.documentElement.append(this.style);
    this.interval = setInterval(() => {
      this.tick();
    }, 150);
    this.tick();
  }

  update(settings: PublicSettings): void {
    if (this.destroyed) {
      return;
    }
    const change = classifySettingsChange(this.settings, settings);
    this.settings = settings;
    if (change.translation) {
      this.unmount();
    } else if (change.style) {
      this.overlay.updateStyle(settings);
    }
    this.tick();
  }

  get pageStatus(): PageStatus {
    if (!this.settings.enabled) {
      return "disabled";
    }
    if (!this.settings[this.platform.id]) {
      return "site-disabled";
    }
    if (!this.settings.configured) {
      return "not-configured";
    }
    if (!this.video) {
      return "no-video";
    }
    if (this.sourceFailure === "download") {
      return "source-error";
    }
    if (this.sourceFailure === "unavailable") {
      return "source-unavailable";
    }
    return this.translator.pageStatus;
  }

  destroy(): void {
    if (this.destroyed) {
      return;
    }
    this.destroyed = true;
    clearInterval(this.interval);
    this.unmount();
    this.logo.unmount();
    this.style.remove();
    this.platform.destroy();
  }

  private stop(): void {
    this.logo.unmount();
    if (this.video) {
      this.unmount();
    }
    this.platform.reset();
  }

  private unmount(): void {
    this.translator.release();
    this.mode = null;
    for (const event of MEDIA_EVENTS) {
      this.video?.removeEventListener(event, this.onMediaChange);
    }
    this.overlay.unmount();
    this.video?.classList.remove("subline-native");
    this.video = null;
    this.source = "";
    this.sourceFailure = undefined;
    this.nativeTrack = undefined;
    this.translator.reset();
  }

  private mount(video: HTMLVideoElement, player: HTMLElement): void {
    this.unmount();
    this.video = video;
    for (const event of MEDIA_EVENTS) {
      video.addEventListener(event, this.onMediaChange);
    }
    this.overlay.mount(player, this.settings);
  }

  private hasReadyCaption(source: CaptionSource, time: number): boolean {
    const captions =
      source.kind === "timeline" ? timedCaptions(source.cues) : null;
    const caption = currentCaption(
      source,
      captions ? captionAt(captions, time) : ""
    );
    return this.translator.hasTranslation(caption.text);
  }

  private requestLanding(source: CaptionSource, video: HTMLVideoElement): void {
    if (source.kind !== "timeline" || source.mode !== "model" || video.paused) {
      return;
    }
    if ((source.id ?? video.currentSrc) !== this.source) {
      return;
    }
    const language =
      source.language === null ? null : supportedLanguage(source.language);
    const text = captionAt(timedCaptions(source.cues), video.currentTime);
    if (!language || !text) {
      return;
    }
    this.translator.prepare(text, language, this.platform.title());
  }

  private tick(completedSeek = false): void {
    this.shown = null;
    this.advance(completedSeek);
    if (!this.destroyed && this.video) {
      this.trace.note(
        this.video,
        this.shown,
        this.translator.state,
        this.translator.provider,
        this.translator.translation
      );
    }
    if (!this.destroyed) {
      this.onStatus?.(this.pageStatus);
    }
  }

  private resolvePlayer(): {
    video: HTMLVideoElement;
    player: HTMLElement;
  } | null {
    if (this.destroyed) {
      return null;
    }
    if (this.video) {
      this.translator.notePlayback(this.video.paused);
    }
    if (!this.connection.active) {
      this.destroy();
      return null;
    }
    if (!this.settings.enabled || !this.settings[this.platform.id]) {
      this.stop();
      return null;
    }
    const pageVideo = this.platform.videoId();
    if (pageVideo !== this.pageVideo) {
      this.pageVideo = pageVideo;
      this.unmount();
      this.platform.reset();
    }
    const video = this.platform.findVideo
      ? this.platform.findVideo()
      : [...document.querySelectorAll("video")].find(
          (v) => visible(v) && !v.ended
        );
    const player = video ? playerFor(video, this.platform) : null;
    if (!video || !player) {
      this.stop();
      return null;
    }
    return { video, player };
  }

  private prepareSource(
    video: HTMLVideoElement,
    player: HTMLElement
  ): CaptionSource | null {
    this.logo.update(this.platform.toolbar(player));
    const source = this.platform.source(video, player);
    if (!this.settings.configured) {
      if (this.video) {
        this.unmount();
      }
      return null;
    }
    if (this.video !== video || !this.overlay.showsIn(player)) {
      this.mount(video, player);
    }
    this.sourceFailure = source.kind === "waiting" ? source.failure : undefined;
    this.overlay.hideNative(!this.sourceFailure);
    if (this.sourceFailure) {
      this.overlay.hide([]);
      video.classList.remove("subline-native");
      this.translator.release();
      this.translator.clear();
      return null;
    }
    if (source.mode !== this.mode) {
      this.translator.release();
      this.translator.clear();
      this.mode = source.mode;
    }
    if (video.seeking) {
      if (!this.hasReadyCaption(source, video.currentTime)) {
        this.translator.clear();
        this.requestLanding(source, video);
      }
      return null;
    }
    const track = selectedTrack(video);
    const sourceId = source.id ?? video.currentSrc;
    if (sourceId !== this.source || track !== this.nativeTrack) {
      this.source = sourceId;
      this.nativeTrack = track;
      this.translator.clear();
      this.translator.release();
    }
    return source;
  }

  private recordShownCaption(
    captions: readonly TimedCaption[] | null,
    time: number,
    text: string,
    language: Language
  ): void {
    const cueIndex =
      captions?.findIndex(
        (item) =>
          item.startTime <= time && time < item.endTime && item.text === text
      ) ?? -1;
    const cue = captions?.[cueIndex];
    this.shown = {
      text,
      language,
      targetLanguage: this.settings.targetLanguage,
      ...(cue && {
        cue: cueIndex,
        start: cue.startTime,
        end: cue.endTime,
        segment: cue.segment,
      }),
    };
  }

  private syncCaption(
    video: HTMLVideoElement,
    source: CaptionSource,
    completedSeek: boolean
  ): void {
    const time = video.currentTime;
    const captions =
      source.kind === "timeline" ? timedCaptions(source.cues) : null;
    const usesModel = source.mode === "model";
    const caption = currentCaption(
      source,
      captions ? captionAt(captions, time) : ""
    );
    this.translator.notePlayback(video.paused);
    this.overlay.hide(caption.layers);
    video.classList.toggle("subline-native", caption.nativeTrack);
    const language =
      source.language === null ? null : supportedLanguage(source.language);
    if (!language) {
      if (source.language !== null || caption.text) {
        this.translator.unsupportedLanguage();
      } else {
        this.translator.release();
        this.translator.clear();
      }
      return;
    }
    const pageTitle = this.platform.title();
    const frame = {
      text: caption.text,
      captionLanguage: language,
      pageTitle,
      cacheOnly: video.paused,
      debounce: captions ? 0 : 300,
    };
    if (completedSeek && caption.text && usesModel) {
      this.translator.show(frame);
    }
    if (usesModel && !video.paused && captions) {
      this.translator.plan(
        time,
        video.playbackRate || 1,
        playbackCues(captions, time),
        language,
        pageTitle
      );
    }
    if (!caption.text || !usesModel) {
      this.translator.clear();
      return;
    }
    this.recordShownCaption(captions, time, caption.text, language);
    if (!completedSeek) {
      this.translator.show(frame);
    }
  }

  private advance(completedSeek: boolean): void {
    const active = this.resolvePlayer();
    if (!active) {
      return;
    }
    const source = this.prepareSource(active.video, active.player);
    if (!source) {
      return;
    }
    this.syncCaption(active.video, source, completedSeek);
  }
}
