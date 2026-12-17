import { vi } from "vitest";

const noop = (): void => undefined;

const chromeEvent = <F extends (...args: never[]) => void>(
  listeners: Set<F>
): chrome.events.Event<F> => ({
  addListener: (listener: F) => {
    listeners.add(listener);
  },
  removeListener: (listener: F) => {
    listeners.delete(listener);
  },
  hasListener: (listener: F) => listeners.has(listener),
  hasListeners: () => listeners.size > 0,
  addRules: noop,
  getRules: noop,
  removeRules: noop,
});

export const portPair = (
  name: string,
  sender?: chrome.runtime.MessageSender
) => {
  const messages = [
    new Set<(message: unknown, port: chrome.runtime.Port) => void>(),
    new Set<(message: unknown, port: chrome.runtime.Port) => void>(),
  ];
  const disconnects = [
    new Set<(port: chrome.runtime.Port) => void>(),
    new Set<(port: chrome.runtime.Port) => void>(),
  ];
  let closed = false;
  const ports: chrome.runtime.Port[] = [0, 1].map((index) => {
    const port: chrome.runtime.Port = {
      name,
      sender: index === 1 ? sender : undefined,
      onMessage: chromeEvent(messages[index]),
      onDisconnect: chromeEvent(disconnects[index]),
      postMessage: vi.fn((message: unknown) => {
        if (closed) {
          throw new Error("Port disconnected");
        }
        queueMicrotask(() => {
          for (const listener of messages[1 - index]) {
            listener(message, ports[1 - index]);
          }
        });
      }),
      disconnect: vi.fn(() => {
        if (closed) {
          return;
        }
        closed = true;
        queueMicrotask(() => {
          for (const listener of disconnects[1 - index]) {
            listener(ports[1 - index]);
          }
        });
      }),
    };
    return port;
  });
  return {
    client: ports[0],
    server: ports[1],
  };
};
