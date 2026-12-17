import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MicrosoftAccess } from "../src/extension/microsoft-access";
import { RecoveryPorts } from "../src/extension/recovery";
import { TranslationStore } from "../src/extension/translation-store";
import { RECOVERY_PORT } from "../src/shared/recovery";
import { MICROSOFT_ORIGIN, translationIdentity } from "../src/shared/settings";
import type { CaptionTranslationSettings } from "../src/shared/settings";
import {
  providerSendWindowMs,
  translationSendsPerSecond,
} from "../src/shared/tuning";
import { bodyText, fakeTab, parseJson, required } from "./fixtures/assert";
import {
  sessionStorage,
  extensionPermissions,
} from "./fixtures/extension-storage";
import { portPair } from "./fixtures/ports";
import { packedCues } from "./fixtures/provider";
import { consentedSettings } from "./fixtures/settings";

const settings = {
  ...consentedSettings,
  apiKey: "key",
  model: "model",
  providerConsent: `https://api.openai.com,${MICROSOFT_ORIGIN}`,
};
const effective: CaptionTranslationSettings = {
  ...settings,
  captionLanguage: "en",
  pageTitle: "Video",
};
const microsoft = { ...effective, provider: "microsoft" as const };
const flush = async () => await vi.advanceTimersByTimeAsync(0);

const deferred = <T = void>() => {
  let done!: (value: T) => void;
  // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
  const promise = new Promise<T>((resolve) => {
    done = resolve;
  });
  return { promise, resolve: done };
};

const postPortMessage = (port: chrome.runtime.Port, message: unknown) => {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- chrome.runtime.Port.postMessage takes only a message argument
  port.postMessage(message);
};

const settleOrErrorMessage = async (
  promise: Promise<unknown>
): Promise<unknown> => {
  try {
    return await promise;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : error;
  }
};

let queues: typeof import("../src/extension/queue");
let session: ReturnType<typeof sessionStorage>;
let pending: {
  texts: string[];
  resolve: (value: Response) => void;
  signal: AbortSignal;
}[];

const answer = (index: number) => {
  pending[index].resolve(
    Response.json(
      pending[index].texts.map((text) => ({
        translations: [{ text: `微软 ${text}`, to: "zh-Hans" }],
      }))
    )
  );
};

const fillSendWindow = (
  queue: InstanceType<
    (typeof import("../src/extension/queue"))["TranslationQueue"]
  >
) => {
  for (let index = 0; index < translationSendsPerSecond; index += 1) {
    void queue.request(`busy-${index}`, microsoft, `Busy ${index}`);
  }
};

const connection = (ports: RecoveryPorts, text = "Current") => {
  const pair = portPair(
    RECOVERY_PORT +
      JSON.stringify({
        type: "translate",
        text,
        captionLanguage: "en",
        pageTitle: "Video",
        revision: "version",
        paused: false,
      }),
    {
      id: "extension",
      tab: fakeTab({ id: 1 }),
      frameId: 0,
      documentId: "document",
      url: "https://www.youtube.com/watch?v=test",
    }
  );
  const received: unknown[] = [];
  pair.client.onMessage.addListener((message) => {
    received.push(message);
  });
  ports.connect(pair.server);
  return { ...pair, received };
};

describe("recovery", () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.resetModules();
    pending = [];
    session = sessionStorage();
    vi.stubGlobal("chrome", {
      runtime: { id: "extension" },
      storage: { session },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn<(_url: string, init: RequestInit) => Promise<Response>>(
        async (_url, init) => {
          const parsed = parseJson(bodyText(init));
          const texts = Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === "string")
            : [];
          const request = deferred<Response>();
          pending.push({
            texts,
            resolve: request.resolve,
            signal: required(init.signal, "fetch signal"),
          });
          return await request.promise;
        }
      )
    );
    queues = await import("../src/extension/queue");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("waits for a late sync reply, then sends the current caption without another event", async () => {
    const queue = new queues.HybridTranslationQueue();
    const ports = new RecoveryPorts(
      queue,
      Promise.resolve(),
      () => settings,
      () => "version",
      () => true
    );
    const { client, received } = connection(ports);
    await flush();
    expect({
      received: [...received],
      pendingCount: pending.length,
    }).toStrictEqual({
      received: [{ type: "sync" }],
      pendingCount: 0,
    });
    postPortMessage(client, { type: "sync-state", paused: false });
    await flush();
    expect(pending.map(({ texts }) => texts)).toStrictEqual([["Current"]]);
    expect(received).toContainEqual({ type: "sent" });
    answer(0);
    await flush();
    expect(received).toContainEqual({
      type: "translation",
      translation: "微软 Current",
      provider: "microsoft",
    });
    expect(pending).toHaveLength(1);
  });

  it("keeps a cache miss paused through synchronization and resumes exactly once", async () => {
    const queue = new queues.HybridTranslationQueue();
    const ports = new RecoveryPorts(
      queue,
      Promise.resolve(),
      () => settings,
      () => "version",
      () => true
    );
    const { client } = connection(ports);
    postPortMessage(client, { type: "sync-state", paused: true });
    await flush();
    expect(pending).toHaveLength(0);
    postPortMessage(client, { type: "state", paused: false });
    postPortMessage(client, { type: "state", paused: false });
    await flush();
    expect(pending).toHaveLength(1);
    client.disconnect();
    await flush();
  });

  it("closes a disconnected cold-start subscription before any request can be sent", async () => {
    const ready = deferred();
    const queue = new queues.HybridTranslationQueue();
    const ports = new RecoveryPorts(
      queue,
      ready.promise,
      () => settings,
      () => "version",
      () => true
    );
    const { client } = connection(ports);
    client.disconnect();
    await flush();
    ready.resolve();
    await flush();
    expect(pending).toHaveLength(0);
  });

  it("rechecks the primary cache even when a shared job already has a controller", async () => {
    const queue = new queues.TranslationQueue();
    fillSendWindow(queue);
    await flush();
    void queue.prefetch(
      "other",
      microsoft,
      packedCues(["Current", "Neighbor"], 8),
      0,
      1,
      {
        fallback: effective,
      }
    );
    await flush();
    queue.pause("other");
    const key = JSON.stringify([...translationIdentity(effective), "Current"]);
    await new TranslationStore().save({
      key,
      translation: "Cached current",
      provider: "openai",
      temporary: false,
    });
    const result = queue.recover(
      "page#resume",
      microsoft,
      "Current",
      effective,
      false,
      true,
      () => {}
    );
    await flush();
    await expect(result).resolves.toStrictEqual({
      translation: "Cached current",
      provider: "openai",
    });
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(pending.flatMap(({ texts }) => texts)).not.toContain("Current");
    queue.reset();
  });

  it("splits an unsent shared pack without sending or rejecting the paused neighbors", async () => {
    const queue = new queues.TranslationQueue();
    fillSendWindow(queue);
    await flush();
    let settled = false;
    const trackPrefetch = async () => {
      await queue.prefetch(
        "other",
        microsoft,
        packedCues(["Current", "Neighbor"], 8),
        0,
        1,
        {
          fallback: effective,
        }
      );
      settled = true;
    };
    void trackPrefetch();
    await flush();
    queue.pause("other");
    const current = queue.recover(
      "page#resume",
      microsoft,
      "Current",
      effective,
      false,
      true,
      () => {}
    );
    await flush();
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect({
      lastTexts: pending.at(-1)?.texts,
      containsNeighbor: pending
        .flatMap(({ texts }) => texts)
        .includes("Neighbor"),
    }).toStrictEqual({
      lastTexts: ["Current"],
      containsNeighbor: false,
    });
    answer(pending.length - 1);
    await flush();
    await expect(current).resolves.toStrictEqual({
      translation: "微软 Current",
      provider: "microsoft",
    });
    expect(settled).toBeFalsy();
    queue.releaseRecovery("page#resume");
    queue.resume("other");
    await flush();
    expect(pending.at(-1)?.texts).toStrictEqual(["Neighbor"]);
    answer(pending.length - 1);
    await flush();
    expect(settled).toBeTruthy();
    queue.reset();
  });

  it("sends surviving shared jobs after another member of their unsent batch is pruned", async () => {
    const queue = new queues.TranslationQueue();
    fillSendWindow(queue);
    await flush();
    void queue.prefetch(
      "other",
      microsoft,
      packedCues(["Pruned", "Survivor"], 8),
      0,
      1,
      {
        fallback: effective,
      }
    );
    await flush();
    const ordinary = queue.request("page", microsoft, "Survivor", {
      fallback: effective,
    });
    queue.release(["other"]);
    const recovered = queue.recover(
      "page#resume",
      microsoft,
      "Survivor",
      effective,
      false,
      true,
      () => {}
    );
    await flush();
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(pending).toHaveLength(translationSendsPerSecond + 1);
    expect(pending.at(-1)?.texts).toStrictEqual(["Pruned", "Survivor"]);
    answer(pending.length - 1);
    await expect(ordinary).resolves.toBe("微软 Survivor");
    await expect(recovered).resolves.toStrictEqual({
      translation: "微软 Survivor",
      provider: "microsoft",
    });
    queue.reset();
  });

  it("does not revive orphaned preview bytes when storage cleanup fails", async () => {
    const key = JSON.stringify([...translationIdentity(microsoft), "Current"]);
    const stored = new Map<string, unknown>([
      ["subline.translation.preview.keys", [key]],
      [`subline.translation.preview:${key}`, "Expired"],
    ]);
    const failingSession = sessionStorage(stored);
    failingSession.remove.mockRejectedValue(new Error("Storage unavailable"));
    vi.stubGlobal("chrome", { storage: { session: failingSession } });
    const queue = new queues.TranslationQueue();
    await expect(
      queue.recover(
        "page#resume",
        microsoft,
        "Current",
        effective,
        false,
        true,
        () => {}
      )
    ).resolves.toBeNull();
    expect(pending).toHaveLength(0);
  });

  it("does not enqueue fallback work after permission is lost during prefetch lookup", async () => {
    let allowed = true;
    const queue = new queues.TranslationQueue(
      new TranslationStore(),
      () => {},
      () => allowed
    );
    const localSession = sessionStorage();
    vi.stubGlobal("chrome", { storage: { session: localSession } });
    const original = required(
      localSession.get.getMockImplementation(),
      "session.get implementation"
    );
    const gate = deferred();
    localSession.get.mockImplementation(async (...args) => {
      await gate.promise;
      return await original(...args);
    });
    const work = queue.prefetch(
      "page",
      microsoft,
      packedCues(["Current"]),
      0,
      1,
      {
        fallback: effective,
      }
    );
    await flush();
    allowed = false;
    queue.cancelFallback();
    gate.resolve();
    await flush();
    await expect(work).resolves.toStrictEqual([null]);
    expect(pending).toHaveLength(0);
  });

  it("uses the existing deadline to finish a sent subscription while storage is stalled", async () => {
    const timeout = new AbortController();
    vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
    const queue = new queues.HybridTranslationQueue();
    const ports = new RecoveryPorts(
      queue,
      Promise.resolve(),
      () => settings,
      () => "version",
      () => true
    );
    const { client, received } = connection(ports);
    let disconnected = false;
    client.onDisconnect.addListener(() => {
      disconnected = true;
    });
    postPortMessage(client, { type: "sync-state", paused: false });
    await flush();
    expect(received).toContainEqual({ type: "sent" });
    const gate = deferred();
    session.set.mockImplementation(async () => {
      await gate.promise;
    });
    answer(0);
    await flush();
    expect(
      received.some(
        (event) =>
          event !== null &&
          typeof event === "object" &&
          "type" in event &&
          event.type === "translation"
      )
    ).toBeFalsy();
    timeout.abort();
    await flush();
    expect(disconnected).toBeTruthy();
    gate.resolve();
    await flush();
    expect(pending).toHaveLength(1);
  });

  it("revokes host access synchronously and ignores an older permission result", async () => {
    const permissions = extensionPermissions();
    vi.stubGlobal("chrome", { permissions });
    const revoked = vi.fn<() => void>();
    const access = new MicrosoftAccess(revoked);
    await access.refresh();
    expect(access.allowed).toBeTruthy();
    const oldResult = deferred<boolean>();
    permissions.contains.mockImplementationOnce(
      async () => await oldResult.promise
    );
    const oldCheck = access.refresh();
    permissions.contains.mockResolvedValue(false);
    const [[removed]] = permissions.onRemoved.addListener.mock.calls;
    removed({ origins: [`${MICROSOFT_ORIGIN}/*`] });
    expect(access.allowed).toBeFalsy();
    expect(revoked).toHaveBeenCalledOnce();
    oldResult.resolve(true);
    await oldCheck;
    await flush();
    expect(access.allowed).toBeFalsy();
  });

  it("does not cancel Microsoft work when an unrelated host permission is removed", async () => {
    const permissions = extensionPermissions();
    vi.stubGlobal("chrome", { permissions });
    const revoked = vi.fn<() => void>();
    const access = new MicrosoftAccess(revoked);
    await access.refresh();
    const [[removed]] = permissions.onRemoved.addListener.mock.calls;
    removed({ origins: ["https://example.org/*"] });
    expect(access.allowed).toBeTruthy();
    expect(revoked).not.toHaveBeenCalled();
  });

  it("settles permission-cancelled fallback jobs without retrying or recording a provider failure", async () => {
    let allowed = true;
    const queue = new queues.TranslationQueue(
      new TranslationStore(),
      () => {},
      () => allowed
    );
    fillSendWindow(queue);
    await flush();
    const work = queue.request("page", microsoft, "Current", {
      fallback: effective,
    });
    const outcome = settleOrErrorMessage(work);
    await flush();
    allowed = false;
    queue.cancelFallback();
    await expect(outcome).resolves.toBe("Subtitles have changed.");
    await expect(
      queue.request("page", microsoft, "Later", { fallback: effective })
    ).rejects.toThrow("Subtitles have changed.");
    allowed = true;
    await vi.advanceTimersByTimeAsync(providerSendWindowMs);
    expect(pending.flatMap(({ texts }) => texts)).not.toContain("Current");
    const retry = queue.request("page", microsoft, "Current", {
      fallback: effective,
    });
    await flush();
    expect(pending.at(-1)?.texts).toStrictEqual(["Current"]);
    answer(pending.length - 1);
    await expect(retry).resolves.toBe("微软 Current");
    queue.reset();
  });
});
