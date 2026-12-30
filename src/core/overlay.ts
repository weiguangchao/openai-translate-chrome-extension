import { t } from "../shared/i18n";
import { failureText } from "../shared/provider-error";
import type { PublicSettings } from "../shared/settings";
import { subtitleMinSize, subtitleReferenceWidth } from "../shared/tuning";

export type TranslationLine =
  | { readonly kind: "none" }
  | { readonly kind: "loading" }
  | { readonly kind: "ready"; readonly translation: string }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "timedOut" }
  | { readonly kind: "repeated" }
  | { readonly kind: "unsupported-language" };

export interface CaptionView {
  readonly original: string;
  readonly line: TranslationLine;
}

type Status = "error" | null;

const lineContent = (
  line: TranslationLine
): { text: string; status: Status } => {
  switch (line.kind) {
    case "none": {
      return { text: "", status: null };
    }
    case "loading": {
      return {
        text: t("翻译中", "Translating", "翻譯中", "翻訳中"),
        status: null,
      };
    }
    case "ready": {
      return { text: line.translation, status: null };
    }
    case "failed": {
      return { text: line.message, status: "error" };
    }
    case "timedOut": {
      return {
        text: t(
          "接口调用超时",
          "Request timed out",
          "API 呼叫逾時",
          "リクエストがタイムアウトしました"
        ),
        status: "error",
      };
    }
    case "unsupported-language": {
      return {
        text: failureText({ kind: "unsupported-language" }),
        status: "error",
      };
    }
    case "repeated": {
      return { text: "", status: null };
    }
    default: {
      const _exhaustive: never = line;
      return _exhaustive;
    }
  }
};

const write = (
  node: HTMLDivElement | null,
  text: string,
  status: Status
): void => {
  if (!node) {
    return;
  }
  node.classList.toggle("error", status === "error");
  if (node.textContent !== text) {
    node.textContent = text;
  }
  node.hidden = !text;
};

const YOUTUBE_PLAYER_SELECTOR = ".html5-video-player";
const YOUTUBE_PROGRESS_BAR_SELECTOR = ".ytp-progress-bar-container";
const YOUTUBE_CHROME_BOTTOM_SELECTOR = ".ytp-chrome-bottom";
const YOUTUBE_CONTROLS_FALLBACK_PX = 64;
const YOUTUBE_CONTROLS_GAP_PX = 16;

const OVERLAY_STYLE = `:host{all:initial}.stack{position:absolute;left:50%;transform:translateX(-50%);width:max-content;max-width:89%;display:flex;flex-direction:column;align-items:center;padding:clamp(3px,0.9375cqw,6px) clamp(8px,2.5cqw,16px);border-radius:8px;box-sizing:border-box;text-align:center;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Helvetica Neue",Arial,sans-serif;line-height:1.46;pointer-events:none;transition:bottom 180ms ease}:host-context(${YOUTUBE_PLAYER_SELECTOR}:not(.ytp-autohide)) .stack{bottom:calc(var(--subline-controls-height,${YOUTUBE_CONTROLS_FALLBACK_PX}px) + ${YOUTUBE_CONTROLS_GAP_PX}px)!important}.stack:not(:has(>.line:not([hidden]))){display:none}.line{max-width:100%;padding:1px 0;white-space:normal;overflow-wrap:anywhere;text-shadow:0 1px 2px rgba(0,0,0,0.6);box-sizing:border-box}.error{color:#ffcc00!important}`;

export class SubtitleOverlay {
  private player: HTMLElement | null = null;
  private host: HTMLDivElement | null = null;
  private original: HTMLDivElement | null = null;
  private translation: HTMLDivElement | null = null;
  private positioned = false;
  private layers: HTMLElement[] = [];
  private controlsObserver: ResizeObserver | null = null;
  private readonly observedControls = new Set<HTMLElement>();

  showsIn(player: HTMLElement): boolean {
    return this.player === player && Boolean(this.host?.isConnected);
  }

  mount(player: HTMLElement, settings: PublicSettings): void {
    this.unmount();
    this.player = player;
    this.positioned = getComputedStyle(player).position === "static";
    if (this.positioned) {
      player.style.position = "relative";
    }
    player.classList.add("subline-player");
    this.host = document.createElement("div");
    this.host.dataset.sublineOverlay = "";
    this.host.style.cssText =
      "position:absolute;inset:0;z-index:2147483646;pointer-events:none;overflow:hidden;container-type:inline-size;";
    const shadow = this.host.attachShadow({ mode: "open" });
    const css = document.createElement("style");
    css.textContent = OVERLAY_STYLE;
    const stack = document.createElement("div");
    stack.className = "stack";
    stack.style.bottom = "2%";
    this.original = document.createElement("div");
    this.original.className = "line original";
    this.translation = document.createElement("div");
    this.translation.className = "line translation";
    for (const node of [this.original, this.translation]) {
      node.setAttribute("dir", "auto");
      node.hidden = true;
    }
    stack.append(this.original, this.translation);
    shadow.append(css, stack);
    this.updateStyle(settings);
    player.append(this.host);
    this.observeControls(player);
  }

  private observeControls(player: HTMLElement): void {
    if (!player.matches(YOUTUBE_PLAYER_SELECTOR)) {
      return;
    }
    this.syncControlsHeight();
    if (typeof ResizeObserver !== "function") {
      return;
    }
    this.controlsObserver = new ResizeObserver(() => {
      this.syncControlsHeight();
    });
    this.observeControlsTargets(player);
  }

  private observeControlsTargets(player: HTMLElement): void {
    if (!this.controlsObserver) {
      return;
    }
    for (const element of this.observedControls) {
      if (!element.isConnected) {
        this.controlsObserver.unobserve(element);
        this.observedControls.delete(element);
      }
    }
    const targets = [
      player,
      player.querySelector<HTMLElement>(YOUTUBE_CHROME_BOTTOM_SELECTOR),
      player.querySelector<HTMLElement>(YOUTUBE_PROGRESS_BAR_SELECTOR),
    ];
    for (const target of targets) {
      if (target && !this.observedControls.has(target)) {
        this.controlsObserver.observe(target);
        this.observedControls.add(target);
      }
    }
  }

  private syncControlsHeight(): void {
    if (!this.player || !this.host) {
      return;
    }
    this.observeControlsTargets(this.player);
    const controls =
      this.player.querySelector<HTMLElement>(YOUTUBE_PROGRESS_BAR_SELECTOR) ??
      this.player.querySelector<HTMLElement>(YOUTUBE_CHROME_BOTTOM_SELECTOR);
    if (!controls) {
      return;
    }
    const playerRect = this.player.getBoundingClientRect();
    const controlsRect = controls.getBoundingClientRect();
    if (playerRect.height <= 0 || controlsRect.height <= 0) {
      return;
    }
    const height = Math.round(playerRect.bottom - controlsRect.top);
    if (height > 0 && height < playerRect.height) {
      this.host.style.setProperty("--subline-controls-height", `${height}px`);
    }
  }

  updateStyle(settings: PublicSettings): void {
    for (const [node, style] of [
      [this.original, settings.original],
      [this.translation, settings.translation],
    ] as const) {
      if (!node) {
        continue;
      }
      node.style.color = style.color;
      node.style.fontSize = `clamp(${Math.min(subtitleMinSize, style.size)}px, ${(style.size * 100) / subtitleReferenceWidth}cqw, ${style.size}px)`;
    }
    const stack = this.host?.shadowRoot?.querySelector<HTMLElement>(".stack");
    if (stack) {
      const hasBackground = settings.backgroundOpacity > 0;
      stack.style.backgroundColor = `rgba(0,0,0,${settings.backgroundOpacity / 100})`;
      stack.style.backdropFilter = hasBackground ? "blur(1px)" : "none";
      stack.style.boxShadow = hasBackground
        ? "inset 0 0 0 1px rgba(255, 255, 255, 0.04)"
        : "none";
      stack.style.gap = `min(${settings.subtitleGap}px, ${(settings.subtitleGap * 100) / subtitleReferenceWidth}cqw)`;
    }
  }

  unmount(): void {
    this.hide([]);
    this.controlsObserver?.disconnect();
    this.controlsObserver = null;
    this.observedControls.clear();
    if (this.player) {
      this.player.classList.remove("subline-player", "subline-captions");
      if (this.positioned && this.player.style.position === "relative") {
        this.player.style.removeProperty("position");
      }
    }
    this.host?.remove();
    this.player = null;
    this.host = null;
    this.original = null;
    this.translation = null;
    this.positioned = false;
  }

  hide(layers: readonly HTMLElement[]): void {
    const next = new Set(layers);
    for (const element of this.layers) {
      if (!next.has(element)) {
        delete element.dataset.sublineCaption;
      }
    }
    for (const element of next) {
      element.dataset.sublineCaption = "";
    }
    this.layers = [...next];
  }

  hideNative(hidden: boolean): void {
    this.player?.classList.toggle("subline-captions", hidden);
  }

  render(view: CaptionView): void {
    write(this.original, view.original, null);
    const { text, status } = lineContent(view.line);
    write(this.translation, text, status);
  }
}
