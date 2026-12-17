import { platformForUrl } from "../shared/platforms";
import type { PlatformId } from "../shared/platforms";
import { RECOVERY_PORT, recoveryRequest } from "../shared/recovery";
import type { RecoveryRequest, RecoveryEvent } from "../shared/recovery";
import type { Settings } from "../shared/settings";
import type { HybridTranslationQueue } from "./queue";

interface Subscription {
  port: chrome.runtime.Port;
  parent: string;
  child: string;
  request: RecoveryRequest;
  platform: PlatformId;
  document?: string;
  paused: boolean;
  synced: boolean;
  closed: boolean;
  unbind?: () => void;
}

export class RecoveryPorts {
  private readonly records = new Map<string, Subscription>();
  private readonly queue: HybridTranslationQueue;
  private readonly ready: Promise<unknown>;
  private readonly settings: () => Settings;
  private readonly revision: () => string;
  private readonly allowed: (platform: PlatformId) => boolean;

  constructor(
    queue: HybridTranslationQueue,
    ready: Promise<unknown>,
    settings: () => Settings,
    revision: () => string,
    allowed: (platform: PlatformId) => boolean
  ) {
    this.queue = queue;
    this.ready = ready;
    this.settings = settings;
    this.revision = revision;
    this.allowed = allowed;
  }

  connect = (port: chrome.runtime.Port): void => {
    if (!port.name.startsWith(RECOVERY_PORT)) {
      return;
    }
    const platform = platformForUrl(port.sender?.url);
    if (
      !platform ||
      port.sender?.id !== chrome.runtime.id ||
      port.sender.tab?.id === undefined
    ) {
      port.disconnect();
      return;
    }
    let request: RecoveryRequest;
    try {
      request = recoveryRequest(port.name);
    } catch {
      port.disconnect();
      return;
    }
    const parent = `${port.sender.tab.id}:${port.sender.frameId}`;
    const record: Subscription = {
      port,
      parent,
      child: `${parent}#resume`,
      request,
      platform,
      document: port.sender.documentId,
      paused: request.paused,
      synced: false,
      closed: false,
    };
    port.onDisconnect.addListener(() => {
      this.close(record);
    });
    port.onMessage.addListener((message: unknown) => {
      if (
        !this.current(record) ||
        message === null ||
        typeof message !== "object"
      ) {
        return;
      }
      const type = "type" in message ? message.type : undefined;
      const paused = "paused" in message ? message.paused : undefined;
      if (
        (type !== "state" && type !== "sync-state") ||
        typeof paused !== "boolean"
      ) {
        return;
      }
      record.paused = paused;
      if (type === "sync-state") {
        record.synced = true;
      }
      this.queue.recoveryState(record.child, paused, record.synced);
    });
    const previous = this.records.get(parent);
    const transfer =
      previous !== undefined &&
      previous.document === record.document &&
      JSON.stringify({ ...previous.request, paused: false }) ===
        JSON.stringify({ ...request, paused: false });
    if (previous) {
      this.close(previous, !transfer);
    }
    this.records.set(parent, record);
    this.queue.recoveryState(record.child, request.paused, false);
    if (!this.post(record, { type: "sync" })) {
      return;
    }
    void this.start(record);
  };

  closeParent(parent: string): void {
    const record = this.records.get(parent);
    if (record) {
      this.close(record);
    }
  }

  closeDocument(parent: string, document?: string): void {
    const record = this.records.get(parent);
    if (record && record.document !== document) {
      this.close(record);
    }
  }

  closeAll(): void {
    for (const record of this.records.values()) {
      this.close(record);
    }
  }

  private current(record: Subscription): boolean {
    return !record.closed && this.records.get(record.parent) === record;
  }

  private valid(record: Subscription): boolean {
    return (
      this.current(record) &&
      record.request.revision === this.revision() &&
      this.settings().provider === "openai" &&
      this.allowed(record.platform)
    );
  }

  private post(record: Subscription, event: RecoveryEvent): boolean {
    if (!this.current(record)) {
      return false;
    }
    try {
      // oxlint-disable-next-line unicorn/require-post-message-target-origin -- chrome.runtime.Port.postMessage takes only a message argument
      record.port.postMessage(event);
      return true;
    } catch {
      this.close(record);
      return false;
    }
  }

  private async start(record: Subscription): Promise<void> {
    try {
      await this.ready;
      if (!this.valid(record)) {
        return;
      }
      const settings = {
        ...this.settings(),
        captionLanguage: record.request.captionLanguage,
        pageTitle: record.request.pageTitle,
      };
      const translated = await this.queue.recover(
        record.child,
        settings,
        record.request.text,
        record.paused,
        record.synced,
        (signal) => {
          if (!this.current(record)) {
            return;
          }
          record.unbind?.();
          const expired = () => {
            queueMicrotask(() => {
              this.close(record);
            });
          };
          signal.addEventListener("abort", expired, { once: true });
          record.unbind = () => {
            signal.removeEventListener("abort", expired);
          };
          try {
            // oxlint-disable-next-line unicorn/require-post-message-target-origin -- chrome.runtime.Port.postMessage takes only a message argument
            record.port.postMessage({ type: "sent" } satisfies RecoveryEvent);
          } catch {
            queueMicrotask(() => {
              this.close(record);
            });
          }
          if (signal.aborted) {
            expired();
          }
        },
        () => this.valid(record)
      );
      if (translated !== null && this.valid(record)) {
        this.post(record, {
          type: "translation",
          translation: translated.translation,
          provider: translated.provider,
        });
      }
    } catch {
      this.post(record, { type: "ended" });
    } finally {
      this.close(record);
    }
  }

  private close(record: Subscription, release = true): void {
    if (record.closed) {
      return;
    }
    record.closed = true;
    record.unbind?.();
    if (this.records.get(record.parent) === record) {
      this.records.delete(record.parent);
      if (release) {
        this.queue.releaseRecovery(record.child);
      }
    }
    try {
      record.port.disconnect();
    } catch {
      // Port may already be disconnected.
    }
  }
}
