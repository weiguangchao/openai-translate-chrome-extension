import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS, applySettingsPatch } from "../src/shared/settings";
import type { Settings } from "../src/shared/settings";
import { loadSettings, saveSettings } from "../src/shared/storage";
import { TOKEN_USAGE_KEY } from "../src/shared/token-usage";
import { Popup } from "../src/ui/popup";
import { required } from "./fixtures/assert";
import { createChromeEvent } from "./fixtures/chrome-event";

vi.mock(import("../src/shared/storage"), () => ({
  isExtension: true,
  loadSettings: vi.fn<typeof loadSettings>(),
  saveSettings: vi.fn<typeof saveSettings>(),
}));

let root: Root;
let stored: Settings;
const openOptionsPage = vi.fn<() => Promise<void>>();
const createTab =
  vi.fn<(properties: chrome.tabs.CreateProperties) => Promise<unknown>>();
const updateTab =
  vi.fn<
    (
      tabId: number,
      properties: chrome.tabs.UpdateProperties
    ) => Promise<unknown>
  >();
const updateWindow =
  vi.fn<
    (windowId: number, info: chrome.windows.UpdateInfo) => Promise<unknown>
  >();
const getContexts = vi.fn<(filter: unknown) => Promise<unknown[]>>();
const queryTabs =
  vi.fn<
    (query: chrome.tabs.QueryInfo) => Promise<{ id: number; url?: string }[]>
  >();
const connectTab =
  vi.fn<
    (
      tabId: number,
      info: chrome.tabs.ConnectInfo
    ) => ReturnType<typeof createStatusPort>
  >();
let initialPageStatus: unknown;
let tabActivated = createChromeEvent<[]>();
let tabUpdated = createChromeEvent<[number, chrome.tabs.TabChangeInfo]>();
let ports: ReturnType<typeof createStatusPort>[];
const getManifest = () => ({ version: "0.1.1" });
const pageValues = new Map<string, string>();

const usage = () => ({
  total: document.querySelector(".popup-usage-total")?.textContent,
  input: document.querySelector(".popup-usage-input")?.textContent,
  output: document.querySelector(".popup-usage-output")?.textContent,
  cache: document.querySelector(".popup-usage-cache")?.textContent,
});

const createStatusPort = (initial: unknown) => {
  const onMessage = createChromeEvent<[unknown]>();
  const onDisconnect = createChromeEvent<[]>();
  queueMicrotask(() => {
    onMessage.emit(initial);
  });
  return {
    onMessage,
    onDisconnect,
    disconnect: vi.fn<() => void>(() => {
      onDisconnect.emit();
    }),
  };
};

const render = async () => {
  await act(async () => {
    await Promise.resolve();
    root.render(<Popup />);
  });
};

const clear = async () => {
  await act(async () => {
    await Promise.resolve();
    root.render(null);
  });
};

const select = (kind: "source" | "target") =>
  required(
    document.querySelector<HTMLSelectElement>(`#popup-${kind}-language`),
    `#popup-${kind}-language`
  );

const displayModeRadio = () =>
  required(
    document.querySelector<HTMLInputElement>(
      'input[name="popup-display-mode"][value="true"]'
    ),
    "display-mode radio"
  );

const pageStatus = () =>
  document.querySelector('[aria-label="Page status"]')?.textContent;

const choose = async (kind: "source" | "target", value: string) => {
  await act(async () => {
    await Promise.resolve();
    select(kind).value = value;
    select(kind).dispatchEvent(new Event("change", { bubbles: true }));
  });
};

const click = async (selector: string) => {
  await act(async () => {
    await Promise.resolve();
    required(
      document.querySelector<HTMLButtonElement>(selector),
      selector
    ).click();
  });
};

describe("popup", () => {
  beforeEach(() => {
    pageValues.clear();
    vi.stubGlobal("localStorage", {
      getItem: (key: string) => pageValues.get(key) ?? null,
      setItem: (key: string, value: string) => pageValues.set(key, value),
      removeItem: (key: string) => pageValues.delete(key),
    });
    stored = {
      ...structuredClone(DEFAULT_SETTINGS),
      provider: "openai",
      apiKey: "test-key",
      model: "provider/model-id",
    };
    vi.mocked(loadSettings)
      .mockReset()
      .mockImplementation(async () => {
        await Promise.resolve();
        return structuredClone(stored);
      });
    vi.mocked(saveSettings)
      .mockReset()
      .mockImplementation(async (value) => {
        await Promise.resolve();
        stored = applySettingsPatch(stored, value);
        return structuredClone(stored);
      });
    openOptionsPage.mockReset().mockResolvedValue(undefined);
    createTab.mockReset().mockResolvedValue({});
    updateTab.mockReset().mockResolvedValue({});
    updateWindow.mockReset().mockResolvedValue({});
    getContexts.mockReset().mockResolvedValue([]);
    queryTabs
      .mockReset()
      .mockResolvedValue([{ id: 7, url: "https://x.com/user/status/1" }]);
    initialPageStatus = "bilingual";
    tabActivated = createChromeEvent<[]>();
    tabUpdated = createChromeEvent<[number, chrome.tabs.TabChangeInfo]>();
    ports = [];
    connectTab.mockReset().mockImplementation(() => {
      const port = createStatusPort(initialPageStatus);
      ports.push(port);
      return port;
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("chrome", {
      runtime: {
        openOptionsPage,
        getManifest,
        getContexts,
        getURL: (path: string) => `chrome-extension://test/${path}`,
      },
      tabs: {
        create: createTab,
        update: updateTab,
        query: queryTabs,
        connect: connectTab,
        onActivated: tabActivated,
        onUpdated: tabUpdated,
      },
      windows: { update: updateWindow },
    });
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(required(document.querySelector("#root"), "#root"));
  });

  afterEach(async () => {
    await act(async () => {
      await Promise.resolve();
      root.unmount();
    });
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("saves each language immediately and retains the latest provider and style settings", async () => {
    await render();
    stored.model = "provider/new-model";
    stored.apiKey = "new-key";
    stored.translation.size = 32;
    await choose("target", "ko");
    expect(stored).toMatchObject({
      targetLanguage: "ko",
      model: "provider/new-model",
      apiKey: "new-key",
      translation: { size: 32 },
    });
    expect(select("target").value).toBe("ko");
    expect(document.querySelector(".popup-model-id")?.textContent).toBe(
      "provider/new-model"
    );
  });

  it("asks for consent only when the configured Provider lacks it", async () => {
    for (const row of [
      { providerConsent: "", hint: "Review caption data consent" },
      { providerConsent: "https://api.openai.com", hint: undefined },
    ]) {
      stored.providerConsent = row.providerConsent;
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await clear();
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render();
      expect(document.querySelector(".popup-setup-action")?.textContent).toBe(
        row.hint
      );
      expect(
        document
          .querySelector(".popup-control .popup-setup-action")
          ?.closest("details")
      ).toBeFalsy();
    }
  });

  it("opens the translation service section directly when consent is missing", async () => {
    stored.providerConsent = "";
    await render();
    await click(".popup-setup-action");
    expect(createTab).toHaveBeenCalledWith({
      url: "chrome-extension://test/index.html#service",
    });
    expect(openOptionsPage).not.toHaveBeenCalled();
  });

  it("gives consent as the only setup step when credentials are already configured", async () => {
    initialPageStatus = "not-configured";
    await render();
    expect(document.querySelector(".popup-page-status")?.textContent).toBe(
      "Caption data consent needed"
    );
    expect(document.querySelector(".popup-setup-action")?.textContent).toBe(
      "Review caption data consent"
    );
    expect(document.querySelector(".popup-setup-hint")).toBeNull();
    expect(document.querySelector(".popup-model-id")?.textContent).toBe(
      "provider/model-id"
    );
  });

  it("reuses an existing settings tab and focuses its window when opening setup", async () => {
    getContexts.mockResolvedValue([
      {
        tabId: 12,
        windowId: 3,
        documentUrl: "chrome-extension://test/index.html?ui=en#appearance",
      },
    ]);
    await render();
    await click(".popup-setup-action");
    expect(updateTab).toHaveBeenCalledWith(12, {
      url: "chrome-extension://test/index.html?ui=en#service",
      active: true,
    });
    expect(updateWindow).toHaveBeenCalledWith(3, { focused: true });
    expect(createTab).not.toHaveBeenCalled();
    expect(openOptionsPage).not.toHaveBeenCalled();
  });

  it("offers one translation-language control with all supported languages", async () => {
    await render();
    expect(document.querySelectorAll("select")).toHaveLength(1);
    expect(
      [...select("target").options].map((option) => [option.value, option.text])
    ).toStrictEqual([
      ["en", "English"],
      ["zh-CN", "Simplified Chinese"],
      ["zh-TW", "Traditional Chinese"],
      ["ja", "Japanese"],
      ["ko", "Korean"],
    ]);
  });

  it("toggles the extension without requiring a configured provider and keeps languages editable", async () => {
    stored.apiKey = "";
    stored.model = "";
    await render();
    await click('[role="switch"]');
    expect(stored.enabled).toBeFalsy();
    expect(
      document.querySelector('[role="switch"]')?.getAttribute("aria-checked")
    ).toBe("false");
    expect(select("target").matches(":disabled")).toBeFalsy();
    await click('[role="switch"]');
    expect(stored.enabled).toBeTruthy();
  });

  it("saves the selected display mode without touching other settings", async () => {
    await render();
    expect(displayModeRadio().checked).toBeFalsy();
    await click('input[name="popup-display-mode"][value="true"]');
    expect(stored).toMatchObject({
      translationOnly: true,
      enabled: true,
      targetLanguage: "zh-CN",
    });
    expect(displayModeRadio().checked).toBeTruthy();
  });

  it("locks quick controls until a save finishes", async () => {
    await render();
    let finish!: () => void;
    vi.mocked(saveSettings).mockImplementationOnce(
      async (patch) =>
        // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
        await new Promise<Settings>((resolve) => {
          finish = () => {
            stored = applySettingsPatch(stored, patch);
            resolve(structuredClone(stored));
          };
        })
    );
    await click('[role="switch"]');
    expect(select("target").matches(":disabled")).toBeTruthy();
    expect(
      document.querySelector('[role="switch"]')?.matches(":disabled")
    ).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
      finish();
    });
    expect(select("target").matches(":disabled")).toBeFalsy();
    expect(
      document.querySelector('[role="switch"]')?.getAttribute("aria-checked")
    ).toBe("false");
  });

  it("restores the saved language after a write failure and clears the error after retrying", async () => {
    await render();
    vi.mocked(saveSettings).mockRejectedValueOnce(
      new Error("Storage unavailable")
    );
    await choose("target", "ja");
    expect({
      stored: stored.targetLanguage,
      selected: select("target").value,
      alert: document.querySelector('[role="alert"]')?.textContent,
      disabled: select("target").matches(":disabled"),
    }).toStrictEqual({
      stored: "zh-CN",
      selected: "zh-CN",
      alert: "Could not save. Try again.",
      disabled: false,
    });
    await choose("target", "ja");
    expect({
      stored: stored.targetLanguage,
      alert: document.querySelector('[role="alert"]'),
    }).toStrictEqual({ stored: "ja", alert: null });
  });

  it("shows cumulative input, output, and cache tokens with compact units", async () => {
    localStorage.setItem(
      TOKEN_USAGE_KEY,
      JSON.stringify({ input: 1_500_000, output: 250_000, cache: 800_000 })
    );
    await render();
    expect(usage()).toStrictEqual({
      total: "1.8M",
      input: "1.5M",
      output: "250K",
      cache: "800K",
    });
    expect({
      total: document
        .querySelector(".popup-usage-total")
        ?.getAttribute("title"),
      cache: document
        .querySelector(".popup-usage-cache")
        ?.getAttribute("title"),
    }).toStrictEqual({ total: "1,750,000", cache: "800,000" });
  });

  it("updates the popup total when recorded tokens change", async () => {
    let listener!: (
      changes: Record<string, { newValue?: unknown }>,
      area: string
    ) => void;
    const removeListener = vi.fn<() => void>();
    vi.stubGlobal("chrome", {
      runtime: { id: "extension-id", openOptionsPage, getManifest },
      tabs: {
        query: queryTabs,
        connect: connectTab,
        onActivated: tabActivated,
        onUpdated: tabUpdated,
      },
      storage: {
        local: {
          get: vi.fn<(key: string) => Promise<Record<string, unknown>>>(
            async (key) => {
              await Promise.resolve();
              return key === TOKEN_USAGE_KEY
                ? { [key]: { input: 1000, output: 0, cache: 200 } }
                : {};
            }
          ),
        },
        onChanged: {
          // oxlint-disable-next-line promise/prefer-await-to-callbacks -- Chrome event listener registration
          addListener: (callback: typeof listener) => {
            listener = callback;
          },
          removeListener,
        },
      },
    });
    await render();
    expect(usage()).toMatchObject({ total: "1K", cache: "200" });
    await act(async () => {
      await Promise.resolve();
      listener(
        {
          [TOKEN_USAGE_KEY]: {
            newValue: { input: 2_500_000, output: 500_000, cache: 1_000_000 },
          },
        },
        "local"
      );
    });
    expect(usage()).toStrictEqual({
      total: "3M",
      input: "2.5M",
      output: "500K",
      cache: "1M",
    });
  });

  it("shows no selected display mode while settings are loading", async () => {
    let finish!: (value: Settings) => void;
    vi.mocked(loadSettings).mockImplementationOnce(
      async () =>
        // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
        await new Promise<Settings>((resolve) => {
          finish = resolve;
        })
    );
    await render();
    expect(
      [
        ...document.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
      ].every((radio) => !radio.checked && radio.matches(":disabled"))
    ).toBeTruthy();
    expect(document.querySelector(".popup-save-state")?.textContent).toBe("");
    await act(async () => {
      await Promise.resolve();
      finish({ ...stored, translationOnly: true });
    });
    expect(
      document.querySelector<HTMLInputElement>('input[value="true"]')?.checked
    ).toBeTruthy();
  });

  it("keeps controls disabled after a load failure and leaves settings accessible", async () => {
    vi.mocked(loadSettings).mockRejectedValueOnce(
      new Error("Storage unavailable")
    );
    await render();
    expect({
      busy: document.querySelector(".popup")?.getAttribute("aria-busy"),
      targetDisabled: select("target").matches(":disabled"),
      target: select("target").selectedOptions[0].textContent,
      model: document.querySelector(".popup-model-empty")?.textContent,
      usage: document.querySelector(".popup-usage-total")?.textContent,
      radiosIdle: [
        ...document.querySelectorAll<HTMLInputElement>('input[type="radio"]'),
      ].every((radio) => !radio.checked && radio.matches(":disabled")),
      switchDisabled: document
        .querySelector('[role="switch"]')
        ?.matches(":disabled"),
      alert: document.querySelector('[role="alert"]')?.textContent,
    }).toStrictEqual({
      busy: "false",
      targetDisabled: true,
      target: "Could not load",
      model: "Could not load",
      usage: "Could not load",
      radiosIdle: true,
      switchDisabled: true,
      alert: "Could not load settings. Reopen the extension.",
    });
    await click(".popup-settings");
    expect(openOptionsPage).toHaveBeenCalledOnce();
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("keeps model and token details collapsed while settings and page status stay visible", async () => {
    await render();
    expect({
      open: required(
        document.querySelector<HTMLDetailsElement>("details"),
        "details"
      ).open,
      summary: document.querySelector("summary")?.textContent,
      model: document.querySelector("details .popup-model-id")?.textContent,
      usageInside:
        document.querySelector("details .popup-usage-total") !== null,
      settings: document.querySelector(".popup-settings")?.textContent,
      status: document.querySelector('[aria-label="Page status"]')?.textContent,
    }).toStrictEqual({
      open: false,
      summary: "Model and usage",
      model: "provider/model-id",
      usageInside: true,
      settings: "Settings",
      status: "Showing bilingual subtitles",
    });
    expect(connectTab).toHaveBeenCalledWith(7, {
      name: "page-status",
      frameId: 0,
    });
  });

  it("updates the open popup as captions are disabled, enabled, and shown in translation-only mode", async () => {
    vi.useFakeTimers();
    await render();
    const seen = [pageStatus()];
    await click('[role="switch"]');
    await act(async () => {
      await Promise.resolve();
      ports[0].onMessage.emit("disabled");
    });
    seen.push(pageStatus());
    await click('[role="switch"]');
    await act(async () => {
      await Promise.resolve();
      ports[0].onMessage.emit("waiting");
    });
    seen.push(pageStatus());
    await act(async () => {
      await Promise.resolve();
      ports[0].onMessage.emit("loading");
    });
    seen.push(pageStatus());
    await act(async () => {
      await Promise.resolve();
      ports[0].onMessage.emit("bilingual");
    });
    seen.push(pageStatus());
    await click('input[name="popup-display-mode"][value="true"]');
    await act(async () => {
      await Promise.resolve();
      ports[0].onMessage.emit("translation-only");
    });
    seen.push(pageStatus());
    expect(seen).toStrictEqual([
      "Showing bilingual subtitles",
      "Subtitles are off",
      "Waiting for captions",
      "Translating the current caption",
      "Showing bilingual subtitles",
      "Showing translated subtitles",
    ]);
  });

  it("follows active tabs and ignores status updates from the previous page", async () => {
    await render();
    const [previous] = ports;
    queryTabs.mockResolvedValue([
      { id: 9, url: "https://www.youtube.com/watch?v=other" },
    ]);
    connectTab.mockImplementationOnce(() => {
      const port = createStatusPort("waiting");
      ports.push(port);
      return port;
    });
    await act(async () => {
      await Promise.resolve();
      tabActivated.emit();
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Waiting for captions");
    await act(async () => {
      await Promise.resolve();
      previous.onMessage.emit("bilingual");
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Waiting for captions");
    await act(async () => {
      await Promise.resolve();
      ports[1].onMessage.emit("translation-only");
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Showing translated subtitles");
  });

  it("does not infer a working page from invalid status replies", async () => {
    for (const response of [undefined, { enabled: true }, "ready"]) {
      initialPageStatus = response;
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await clear();
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render();
      expect(
        document.querySelector('[aria-label="Page status"]')?.textContent
      ).toBe("Could not read this page's status");
    }
  });

  it("distinguishes unsupported pages from a disconnected content script and reconnects after navigation", async () => {
    await render();
    await act(async () => {
      await Promise.resolve();
      ports[0].onDisconnect.emit();
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Could not read this page's status");
    await act(async () => {
      await Promise.resolve();
      tabUpdated.emit(9, { status: "complete" });
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Could not read this page's status");
    initialPageStatus = "original";
    await act(async () => {
      await Promise.resolve();
      tabUpdated.emit(7, { status: "complete" });
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Showing original subtitles");
    queryTabs.mockResolvedValue([{ id: 7, url: "https://example.org/" }]);
    await act(async () => {
      await Promise.resolve();
      tabUpdated.emit(7, { url: "https://example.org/" });
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Subtitles are not supported on this page");
  });

  it("discards an earlier tab lookup when the active tab changes again", async () => {
    await render();
    let finish!: (tabs: { id: number; url: string }[]) => void;
    queryTabs.mockImplementationOnce(
      async () =>
        // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
        await new Promise<{ id: number; url: string }[]>((resolve) => {
          finish = resolve;
        })
    );
    await act(async () => {
      await Promise.resolve();
      tabActivated.emit();
    });
    queryTabs.mockResolvedValue([{ id: 9, url: "https://example.org/" }]);
    await act(async () => {
      await Promise.resolve();
      tabActivated.emit();
    });
    await act(async () => {
      await Promise.resolve();
      finish([{ id: 7, url: "https://x.com/user/status/1" }]);
    });
    expect(
      document.querySelector('[aria-label="Page status"]')?.textContent
    ).toBe("Subtitles are not supported on this page");
  });

  it("stops following tabs when the popup closes", async () => {
    await render();
    await act(async () => {
      await Promise.resolve();
      root.render(null);
    });
    queryTabs.mockClear();
    await act(async () => {
      await Promise.resolve();
      tabActivated.emit();
      tabUpdated.emit(7, { status: "complete" });
      ports[0].onMessage.emit("disabled");
    });
    expect(queryTabs).not.toHaveBeenCalled();
    expect(ports[0].disconnect).toHaveBeenCalledOnce();
  });

  it("reports source-error and source-unavailable separately from waiting and translation failure", async () => {
    for (const [status, text] of [
      [
        "source-error",
        "Caption track failed to load; website captions restored",
      ],
      [
        "source-unavailable",
        "Caption track unavailable; website captions restored",
      ],
    ] as const) {
      initialPageStatus = status;
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await clear();
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render();
      expect(
        document.querySelector('[aria-label="Page status"]')?.textContent
      ).toBe(text);
    }
  });
});
