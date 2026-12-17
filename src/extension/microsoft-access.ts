import { MICROSOFT_ORIGIN } from "../shared/settings";

export class MicrosoftAccess {
  allowed = false;
  private version = 0;
  private readonly revoked: () => void;

  constructor(revoked: () => void) {
    this.revoked = revoked;
    chrome.permissions.onRemoved.addListener(({ origins }) => {
      const matchesMicrosoftOrigin = (origins ?? []).some((origin) => {
        if (origin === "<all_urls>") {
          return true;
        }
        const host = /^(?:\*|https):\/\/(?<host>[^/]+)\//u.exec(origin)?.groups
          ?.host;
        return (
          host === "*" ||
          host === "edge.microsoft.com" ||
          (host !== undefined &&
            host.startsWith("*.") &&
            "edge.microsoft.com".endsWith(host.slice(1)))
        );
      });
      if (!matchesMicrosoftOrigin) {
        return;
      }
      this.version += 1;
      this.allowed = false;
      this.revoked();
      void this.refresh();
    });
    chrome.permissions.onAdded.addListener(() => {
      void this.refresh();
    });
  }

  async refresh(): Promise<void> {
    this.version += 1;
    const { version } = this;
    let allowed = false;
    try {
      allowed = await chrome.permissions.contains({
        origins: [`${MICROSOFT_ORIGIN}/*`],
      });
    } catch {
      // Ignore permission query errors and treat access as disallowed.
    }
    if (version !== this.version) {
      return;
    }
    const revoked = this.allowed && !allowed;
    this.allowed = allowed;
    if (revoked) {
      this.revoked();
    }
  }
}
