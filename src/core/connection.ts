import type { ContentRequest, Reply } from "../shared/messages";

export class ExtensionConnection {
  private invalidated = false;

  private readonly onInvalidated: () => void;

  constructor(onInvalidated: () => void) {
    this.onInvalidated = onInvalidated;
  }

  get active(): boolean {
    if (typeof chrome === "undefined" || !chrome.runtime?.id) {
      this.invalidate();
    }
    return !this.invalidated;
  }

  connect(name: string): chrome.runtime.Port {
    if (!this.active) {
      throw new Error("Extension context invalidated.");
    }
    return chrome.runtime.connect({ name });
  }

  async sendMessage<T = unknown>(
    message: ContentRequest
  ): Promise<Reply<T> | undefined> {
    try {
      const response = await Promise.resolve().then(async () => {
        if (!this.active) {
          throw new Error("Extension context invalidated.");
        }
        return await chrome.runtime.sendMessage<
          ContentRequest,
          Reply<T> | undefined
        >(message);
      });
      if (!this.active) {
        throw new Error("Extension context invalidated.");
      }
      return response;
    } catch (error) {
      if (
        !this.active ||
        (error instanceof Error &&
          /extension context invalidated/iu.test(error.message))
      ) {
        this.invalidate();
      }
      throw error;
    }
  }

  private invalidate(): void {
    if (this.invalidated) {
      return;
    }
    this.invalidated = true;
    this.onInvalidated();
  }
}
