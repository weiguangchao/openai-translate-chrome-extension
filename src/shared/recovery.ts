import { readTranslatedCaption } from "./caption-translation";
import { readTranslateRequest } from "./messages";
import type { TranslateRequest } from "./messages";
import type { ProviderKind } from "./settings";

export const RECOVERY_PORT = "subline-recovery:";

export interface RecoveryRequest extends TranslateRequest {
  revision: string;
  paused: boolean;
}

export type RecoveryEvent =
  | { type: "sync" | "sent" | "ended" }
  | { type: "translation"; translation: string; provider: ProviderKind };

export const recoveryRequest = (name: string): RecoveryRequest => {
  const value: unknown = JSON.parse(name.slice(RECOVERY_PORT.length));
  if (value === null || typeof value !== "object") {
    throw new Error("Invalid recovery request");
  }
  const paused = "paused" in value ? value.paused : undefined;
  const revision = "revision" in value ? value.revision : undefined;
  if (typeof paused !== "boolean" || typeof revision !== "string") {
    throw new TypeError("Invalid recovery state");
  }
  return { ...readTranslateRequest(value), paused, revision };
};

export const recoveryEvent = (value: unknown): RecoveryEvent | null => {
  if (value === null || typeof value !== "object") {
    return null;
  }
  const type = "type" in value ? value.type : undefined;
  if (type === "sync" || type === "sent" || type === "ended") {
    return { type };
  }
  const translated = readTranslatedCaption(value);
  return type === "translation" && translated !== null
    ? {
        type,
        translation: translated.translation,
        provider: translated.provider,
      }
    : null;
};
