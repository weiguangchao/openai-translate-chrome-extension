import {
  providerSendWindowMs,
  providerTimeoutMs,
  translationSendsPerSecond,
} from "../tuning";

export interface ProviderSendPolicy {
  canSend: () => boolean;
  priority: () => number;
  onStart?: (signal: AbortSignal) => void;
}

interface PendingSend {
  origin: string;
  signal?: AbortSignal;
  policy?: ProviderSendPolicy;
  start: () => void;
  cancel: () => void;
}

const pending: PendingSend[] = [];
const sentAt: { at: number; origin: string }[] = [];
let timer: ReturnType<typeof setTimeout> | undefined;

const toError = (reason: unknown): Error =>
  reason instanceof Error ? reason : new Error(String(reason));

const countedSends = (origin: string): { at: number }[] =>
  sentAt.filter((sent) => sent.origin === origin);

export const wakeProviderRequests = (): void => {
  clearTimeout(timer);
  timer = undefined;
  const now = Date.now();
  for (let index = sentAt.length - 1; index >= 0; index -= 1) {
    if (now - sentAt[index].at >= providerSendWindowMs) {
      sentAt.splice(index, 1);
    }
  }
  // oxlint-disable-next-line unicorn/no-array-sort -- tsconfig lib is ES2022 without Array#toSorted
  const ordered = [...pending].sort(
    (a, b) => (a.policy?.priority() ?? 0) - (b.policy?.priority() ?? 0)
  );
  for (const send of ordered) {
    if (!pending.includes(send)) {
      continue;
    }
    if (countedSends(send.origin).length >= translationSendsPerSecond) {
      continue;
    }
    if (send.policy && !send.policy.canSend()) {
      continue;
    }
    pending.splice(pending.indexOf(send), 1);
    send.signal?.removeEventListener("abort", send.cancel);
    send.start();
  }
  let delay = Infinity;
  for (const send of pending) {
    const counted = countedSends(send.origin);
    if (counted.length < translationSendsPerSecond) {
      continue;
    }
    delay = Math.min(delay, providerSendWindowMs - (now - counted[0].at));
  }
  if (Number.isFinite(delay)) {
    timer = setTimeout(wakeProviderRequests, Math.max(0, delay));
  }
};

export const providerFetch = async (
  url: string,
  init: Omit<RequestInit, "signal">,
  signal?: AbortSignal,
  policy?: ProviderSendPolicy
): Promise<{ response: Response; signal: AbortSignal }> => {
  const post = init.method?.toUpperCase() === "POST";
  const { origin } = new URL(url);
  // oxlint-disable-next-line promise/avoid-new -- deferred fetch scheduled by wakeProviderRequests
  return await new Promise((resolve, reject) => {
    const run = async () => {
      try {
        signal?.throwIfAborted();
        const deadline = signal
          ? AbortSignal.any([signal, AbortSignal.timeout(providerTimeoutMs)])
          : AbortSignal.timeout(providerTimeoutMs);
        if (post) {
          sentAt.push({ at: Date.now(), origin });
        }
        try {
          policy?.onStart?.(deadline);
        } catch {
          // Ignore observer callback errors.
        }
        const response = await fetch(url, { ...init, signal: deadline });
        resolve({ response, signal: deadline });
      } catch (error) {
        reject(toError(error));
      }
    };
    const start = () => {
      void run();
    };
    if (signal?.aborted === true) {
      reject(toError(signal.reason));
      return;
    }
    if (!post) {
      start();
      return;
    }
    const send: PendingSend = {
      origin,
      signal,
      policy,
      start,
      cancel: () => {
        const index = pending.indexOf(send);
        if (index !== -1) {
          pending.splice(index, 1);
        }
        reject(toError(signal?.reason));
        wakeProviderRequests();
      },
    };
    pending.push(send);
    signal?.addEventListener("abort", send.cancel, { once: true });
    wakeProviderRequests();
  });
};
