/* oxlint-disable eslint/max-classes-per-file -- co-located Error subclasses sharing TranslateFailure without circular imports */
import { t } from "./i18n";

export type TranslateFailure =
  | { readonly kind: "timeout" }
  | { readonly kind: "copied-source" }
  | { readonly kind: "unsupported-language" }
  | { readonly kind: "http"; readonly status: number; readonly message: string }
  | { readonly kind: "error"; readonly message: string };

export const failureText = (failure: TranslateFailure): string => {
  switch (failure.kind) {
    case "timeout": {
      return t(
        "接口请求超时，请检查网络或更换响应更快的模型。",
        "The request timed out. Check your network or choose a faster model.",
        "API 請求逾時，請檢查網路或改用回應更快的模型。",
        "リクエストがタイムアウトしました。ネットワークを確認するか、応答の速いモデルに切り替えてください。"
      );
    }
    case "unsupported-language": {
      return t(
        "原文语言不支持",
        "Unsupported subtitle language",
        "不支援原文語言",
        "字幕の言語に対応していません"
      );
    }
    case "copied-source": {
      return t(
        "译文与原文相同。",
        "The translation matches the source text.",
        "譯文與原文相同。",
        "翻訳が原文と同じです。"
      );
    }
    case "http":
    case "error": {
      return failure.message;
    }
    default: {
      const _exhaustive: never = failure;
      return _exhaustive;
    }
  }
};

export class ProviderHttpError extends Error {
  readonly failure: TranslateFailure;
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = "ProviderHttpError";
    this.status = status;
    this.failure = { kind: "http", status, message };
  }
}

export class ProviderTimeoutError extends Error {
  readonly failure = { kind: "timeout" } as const;
  constructor() {
    super(failureText({ kind: "timeout" }));
    this.name = "ProviderTimeoutError";
  }
}

export class RepeatedSourceError extends Error {
  readonly failure = { kind: "copied-source" } as const;
  constructor() {
    super(failureText({ kind: "copied-source" }));
    this.name = "RepeatedSourceError";
  }
}

export class UnsupportedLanguageError extends Error {
  readonly failure = { kind: "unsupported-language" } as const;
  constructor() {
    super(failureText({ kind: "unsupported-language" }));
    this.name = "UnsupportedLanguageError";
  }
}

export const failureOf = (
  error: unknown,
  fallback: string
): TranslateFailure => {
  if (
    error instanceof ProviderHttpError ||
    error instanceof ProviderTimeoutError ||
    error instanceof RepeatedSourceError ||
    error instanceof UnsupportedLanguageError
  ) {
    return error.failure;
  }
  return {
    kind: "error",
    message: error instanceof Error ? error.message : fallback,
  };
};
