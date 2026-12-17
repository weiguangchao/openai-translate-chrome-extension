export type PlatformId = "youtube" | "x";

export interface PlatformSite {
  id: PlatformId;
  domains: readonly string[];
  matches: readonly string[];
}

export const PLATFORMS: readonly PlatformSite[] = [
  {
    id: "youtube",
    domains: ["youtube.com"],
    matches: ["https://www.youtube.com/*", "https://m.youtube.com/*"],
  },
  {
    id: "x",
    domains: ["x.com", "twitter.com"],
    matches: ["https://x.com/*", "https://twitter.com/*"],
  },
];

export const platformMatches = PLATFORMS.flatMap(
  (platform) => platform.matches
);

export const platformForUrl = (
  value: string | undefined
): PlatformId | undefined => {
  let url: URL;
  try {
    url = new URL(value ?? "");
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:") {
    return undefined;
  }
  return PLATFORMS.find((platform) =>
    platform.domains.some(
      (domain) => url.hostname === domain || url.hostname.endsWith(`.${domain}`)
    )
  )?.id;
};
