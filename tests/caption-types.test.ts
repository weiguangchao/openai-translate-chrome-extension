import { describe, expectTypeOf, it } from "vitest";

import type { SourceCache } from "../src/core/bridge/source-cache";
import type { TimedCaption } from "../src/core/timeline";
import type { CaptionFrame } from "../src/core/translator";
import type { PlaybackCue } from "../src/shared/playback-plan";
import type { PublicSettings, Settings } from "../src/shared/settings";

type CachedSource = NonNullable<SourceCache["state"]["source"]>;
type CaptionFields = Pick<TimedCaption, keyof TimedCaption>;
type LeafPaths<T, Prefix extends string = ""> = {
  [K in keyof T & string]: T[K] extends object
    ? LeafPaths<T[K], `${Prefix}${K}.`>
    : `${Prefix}${K}`;
}[keyof T & string];

type DisclosedSettingPath =
  | "backgroundOpacity"
  | "baseUrl"
  | "apiKey"
  | "enabled"
  | "model"
  | "original.color"
  | "original.size"
  | "provider"
  | "providerConsent"
  | "subtitleGap"
  | "targetLanguage"
  | "translation.color"
  | "translation.size"
  | "translationOnly"
  | "uiLanguage"
  | "x"
  | "youtube";

describe("caption type contracts", () => {
  it("enforces caption ownership, public secret exclusion, and privacy disclosure at compile time", () => {
    expectTypeOf<CaptionFrame["text"]>().toEqualTypeOf<string>();
    expectTypeOf<Pick<PlaybackCue, "start" | "end">>().toEqualTypeOf<{
      readonly start: number;
      readonly end: number;
    }>();
    expectTypeOf<PlaybackCue>().toEqualTypeOf<Readonly<PlaybackCue>>();
    expectTypeOf<CaptionFields>().toEqualTypeOf<Readonly<CaptionFields>>();
    expectTypeOf<Pick<SourceCache, "state" | "revision">>().toEqualTypeOf<
      Readonly<Pick<SourceCache, "state" | "revision">>
    >();
    expectTypeOf<CachedSource>().toEqualTypeOf<Readonly<CachedSource>>();
    expectTypeOf<CachedSource[number]>().toEqualTypeOf<
      Readonly<CachedSource[number]>
    >();
    expectTypeOf<
      keyof PublicSettings &
        ("apiKey" | "baseUrl" | "model" | "providerConsent")
    >().toEqualTypeOf<never>();
    expectTypeOf<LeafPaths<Settings>>().toEqualTypeOf<DisclosedSettingPath>();
  });
});
