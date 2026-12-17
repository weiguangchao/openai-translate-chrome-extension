import type { PlatformId } from "../shared/platforms";
import type { SourceFailure, SourceMode } from "./bridge/protocol";
import type { TimedCue } from "./cues";

export interface LiveCaption {
  text: string;
  layers: HTMLElement[];
  nativeTrack: boolean;
}

interface SourceBase {
  mode: SourceMode;
  id?: string;
  language: string | null;
}

export type CaptionSource =
  | (SourceBase & {
      kind: "timeline";
      cues: readonly TimedCue[];
      layers: () => HTMLElement[];
    })
  | (SourceBase & { kind: "live"; read: () => LiveCaption })
  | (SourceBase & { kind: "waiting"; failure?: SourceFailure });

export interface PlayerToolbar {
  container: HTMLElement;
  button: HTMLElement;
}

export interface Platform {
  readonly id: PlatformId;
  readonly style: string;
  videoId: () => string;
  title: () => string;
  findVideo?: () => HTMLVideoElement | undefined;
  findPlayer: (video: HTMLVideoElement) => HTMLElement | null;
  toolbar: (player: HTMLElement) => PlayerToolbar | null;
  source: (video: HTMLVideoElement, player: HTMLElement) => CaptionSource;
  reset: () => void;
  destroy: () => void;
}

export type PlatformFactory = (changed: () => void) => Platform;

export const pageTitle = (siteSuffix: RegExp): string =>
  document.title
    .replace(/^\(\d+\+?\)\s*/u, "")
    .replace(siteSuffix, "")
    .trim();
