import { supportedLanguage } from "../shared/languages";
import type { TimelineState } from "./bridge/protocol";
import type { TimedCue } from "./cues";
import { authoredSubtitleCaptions } from "./sentences";

const cueTextCache = new WeakMap<
  TextTrackCue,
  { source: unknown; text: string }
>();

const isVttCue = (cue: TextTrackCue): cue is VTTCue =>
  "getCueAsHTML" in cue && typeof cue.getCueAsHTML === "function";

export const captionText = (cue: TextTrackCue): string => {
  const source = "text" in cue ? cue.text : undefined;
  const cached = cueTextCache.get(cue);
  if (cached && cached.source === source) {
    return cached.text;
  }
  let raw = "";
  if (isVttCue(cue)) {
    raw = cue.getCueAsHTML().textContent ?? "";
  } else if ("text" in cue) {
    raw = String(cue.text);
  }
  const text = raw.trim();
  cueTextCache.set(cue, { source, text });
  return text;
};

export const selectedTrack = (video: HTMLVideoElement): TextTrack | undefined =>
  [...video.textTracks].find(
    (track) =>
      track.mode === "showing" && ["subtitles", "captions"].includes(track.kind)
  );

export class NativeTimeline {
  private readonly changed: (() => void) | undefined;
  private video: HTMLVideoElement | null = null;
  private src = "";
  private track: TextTrack | undefined;
  private cues: TimedCue[] | null = null;
  private captions: TimedCue[] | null = null;
  private generation = 0;

  constructor(changed?: () => void) {
    this.changed = changed;
  }

  read(video: HTMLVideoElement): TimelineState {
    const track = selectedTrack(video);
    if (
      video !== this.video ||
      video.currentSrc !== this.src ||
      track !== this.track
    ) {
      this.reset();
      this.video = video;
      this.src = video.currentSrc;
      this.track = track;
    }
    const cues = track?.cues
      ? [...track.cues].map((cue) => ({
          startTime: cue.startTime,
          endTime: cue.endTime,
          text: captionText(cue),
        }))
      : null;
    const previous = this.cues;
    if (
      !cues ||
      !previous ||
      cues.length !== previous.length ||
      cues.some(
        (cue, i) =>
          cue.startTime !== previous[i].startTime ||
          cue.endTime !== previous[i].endTime ||
          cue.text !== previous[i].text
      )
    ) {
      this.cues = cues;
      this.generation += 1;
      const { generation } = this;
      if (
        cues !== null &&
        cues.length > 0 &&
        track !== undefined &&
        supportedLanguage(track.language)
      ) {
        void this.loadCaptions(cues, track.language, generation);
      } else {
        this.captions = cues;
      }
    }
    return {
      mode: video.readyState >= 1 ? "model" : "checking",
      source: this.captions,
      language: track ? track.language : null,
    };
  }

  private async loadCaptions(
    cues: TimedCue[],
    language: string,
    generation: number
  ): Promise<void> {
    const captions = await authoredSubtitleCaptions(cues, language);
    if (generation !== this.generation || this.cues !== cues) {
      return;
    }
    this.captions = captions;
    this.changed?.();
  }

  reset(): void {
    this.video = null;
    this.src = "";
    this.track = undefined;
    this.cues = null;
    this.captions = null;
    this.generation += 1;
  }
}
