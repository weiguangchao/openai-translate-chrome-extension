import type { PlatformId } from "../../shared/platforms";
import { bridgeMessages, readTimelineState } from "./protocol";
import type { TimelineState } from "./protocol";

export class BridgeTimeline {
  private readonly changed: () => void;
  private readonly messages: ReturnType<typeof bridgeMessages>;
  private requestId = 0;
  private pendingId = 0;
  private requestedAt = -Infinity;
  private context = "";
  private state: TimelineState | null = null;
  private revision = -1;

  constructor(channel: PlatformId, changed: () => void) {
    this.changed = changed;
    this.messages = bridgeMessages(channel);
    window.addEventListener("message", this.receive);
  }

  read(videoId: string, refresh = false): TimelineState | null {
    const context = videoId;
    if (context !== this.context) {
      this.reset();
      this.context = context;
    }
    if (refresh) {
      this.state = null;
      this.revision = -1;
      this.requestedAt = -Infinity;
    }
    if (Date.now() - this.requestedAt >= 1000) {
      this.requestedAt = Date.now();
      this.requestId += 1;
      this.pendingId = this.requestId;
      window.postMessage(
        {
          type: this.messages.request,
          requestId: this.pendingId,
          videoId,
          revision: this.revision,
        },
        location.origin
      );
    }
    return this.state;
  }

  private readonly receive = (event: MessageEvent) => {
    const data: unknown = event.data;
    if (
      event.source !== window ||
      event.origin !== location.origin ||
      data === null ||
      typeof data !== "object" ||
      !("type" in data) ||
      data.type !== this.messages.response ||
      !this.pendingId ||
      !("requestId" in data) ||
      data.requestId !== this.pendingId ||
      ("unchanged" in data && data.unchanged === true) ||
      !("revision" in data) ||
      typeof data.revision !== "number" ||
      !Number.isSafeInteger(data.revision)
    ) {
      return;
    }
    const state = "state" in data ? readTimelineState(data.state) : null;
    if (!state) {
      return;
    }
    this.state = state;
    this.revision = data.revision;
    this.changed();
  };

  reset(): void {
    if (this.pendingId) {
      window.postMessage(
        { type: this.messages.stop, requestId: this.pendingId },
        location.origin
      );
    }
    this.context = "";
    this.state = null;
    this.pendingId = 0;
    this.requestedAt = -Infinity;
    this.revision = -1;
  }

  destroy(): void {
    this.reset();
    window.removeEventListener("message", this.receive);
  }
}
