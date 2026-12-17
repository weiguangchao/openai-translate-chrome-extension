export const PLAYER = ".html5-video-player";
export const CAPTION_LAYER = ".ytp-caption-window-container";

export const youtubeVideoId = (): string =>
  new URL(location.href).searchParams.get("v") ??
  location.pathname.split("/")[2] ??
  "";

export const subtitlesHidden = (element: Element): boolean =>
  element.closest(".ad-showing") !== null ||
  element
    .closest(PLAYER)
    ?.querySelector(".ytp-subtitles-button")
    ?.getAttribute("aria-pressed") === "false";
