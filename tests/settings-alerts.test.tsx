import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { browserUiLanguage, setUiLanguage } from "../src/shared/i18n";
import { DEFAULT_SETTINGS, applySettingsPatch } from "../src/shared/settings";
import type { Settings } from "../src/shared/settings";
import {
  allowApiHost,
  apiAction,
  loadCachedModels,
  loadSettings,
  saveCachedModels,
  saveSettings,
} from "../src/shared/storage";
import { App } from "../src/ui/app";
import { required, setInputValue } from "./fixtures/assert";

const environment = vi.hoisted(() => ({ extension: true }));
vi.mock(import("../src/shared/storage"), () => ({
  get isExtension() {
    return environment.extension;
  },
  allowApiHost: vi.fn<typeof allowApiHost>(),
  apiAction: vi.fn<typeof apiAction>(),
  loadCachedModels: vi.fn<typeof loadCachedModels>(),
  loadSettings: vi.fn<typeof loadSettings>(),
  saveCachedModels: vi.fn<typeof saveCachedModels>(),
  saveSettings: vi.fn<typeof saveSettings>(),
}));

let root: Root;
let stored: Settings;

const navigate = async (name: string) => {
  await act(async () => {
    await Promise.resolve();
    required(
      [...document.querySelectorAll<HTMLButtonElement>("nav button")].find(
        (button) => button.textContent === name
      ),
      `nav button ${name}`
    ).click();
  });
};

const render = async (page = "general") => {
  if (page === "service") {
    window.history.replaceState(null, "", "#service");
  }
  await act(async () => {
    await Promise.resolve();
    root.render(<App />);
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

const advance = async (milliseconds: number) => {
  await act(async () => {
    await Promise.resolve();
    return vi.advanceTimersByTime(milliseconds);
  });
};

const clear = async () => {
  await act(async () => {
    await Promise.resolve();
    root.render(null);
  });
};

const remount = async () => {
  await act(async () => {
    await Promise.resolve();
    root.unmount();
  });
  root = createRoot(required(document.querySelector("#root"), "#root"));
};

const typeBaseUrl = async (value: string) => {
  await act(async () => {
    await Promise.resolve();
    const input = required(
      document.querySelector<HTMLInputElement>("#base-url"),
      "#base-url"
    );
    setInputValue(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const text = (selector: string) =>
  document.querySelector(selector)?.textContent;

const enabledState = () =>
  document
    .querySelector('[aria-label="Enable subtitles"]')
    ?.getAttribute("aria-checked");

const temporaryConsent = () =>
  document.querySelectorAll<HTMLInputElement>(".consent-check input")[1];

const providerConsent = () =>
  required(
    document.querySelector<HTMLInputElement>(".consent-check input"),
    ".consent-check"
  );

const connectionStatus = () => text('[aria-label="Connection test"]');

const resetButtonFor = (heading: string) =>
  [...document.querySelectorAll<HTMLElement>(".settings-section")]
    .find((section) => section.querySelector("h2")?.textContent === heading)
    ?.querySelector<HTMLButtonElement>(".reset-style");

const numberInput = (selector: string) =>
  Number(
    required(document.querySelector<HTMLInputElement>(selector), selector).value
  );

const colorInput = (selector: string) =>
  required(
    document.querySelector<HTMLInputElement>(selector),
    selector
  ).value.toUpperCase();

const currentStyle = () => ({
  original: {
    color: colorInput("#original-color"),
    size: numberInput("#original-size"),
  },
  translation: {
    color: colorInput("#translation-color"),
    size: numberInput("#translation-size"),
  },
  subtitleGap: numberInput("#subtitle-gap"),
  backgroundOpacity: numberInput("#background-opacity"),
});

describe("settings alerts", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    window.history.replaceState(null, "", location.pathname);
    environment.extension = true;
    stored = {
      ...structuredClone(DEFAULT_SETTINGS),
      provider: "openai",
      apiKey: "test-key",
      model: "test-model",
    };
    vi.mocked(loadSettings).mockImplementation(async () => {
      await Promise.resolve();
      return structuredClone(stored);
    });
    vi.mocked(allowApiHost).mockResolvedValue(undefined);
    vi.mocked(loadCachedModels).mockResolvedValue([]);
    vi.mocked(saveCachedModels).mockResolvedValue(undefined);
    vi.mocked(saveSettings).mockImplementation(async (patch) => {
      await Promise.resolve();
      stored = applySettingsPatch(stored, patch);
      return structuredClone(stored);
    });
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("chrome", {
      runtime: { getManifest: () => ({ version: "0.1.2" }) },
    });
    document.body.innerHTML = '<div id="root"></div>';
    root = createRoot(required(document.querySelector("#root"), "#root"));
  });

  afterEach(async () => {
    await act(async () => {
      await Promise.resolve();
      root.unmount();
    });
    setUiLanguage(browserUiLanguage());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("keeps edits made while saving as an unsaved draft", async () => {
    let finish!: () => void;
    vi.mocked(saveSettings).mockImplementationOnce(
      async (patch) =>
        // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
        await new Promise((resolve) => {
          finish = () => {
            stored = applySettingsPatch(stored, patch);
            resolve(structuredClone(stored));
          };
        })
    );
    await render();
    await click('[aria-label="Enable subtitles"]');
    await click(".save-button");
    await click('[aria-label="Enable subtitles"]');
    await act(async () => {
      await Promise.resolve();
      finish();
    });
    expect(enabledState()).toBe("true");
    expect(text(".save-button")).toContain("Save changes");
    expect(
      required(
        document.querySelector<HTMLButtonElement>(".save-button"),
        ".save-button"
      ).disabled
    ).toBeFalsy();
  });

  it("switches the interface language after saving the General setting", async () => {
    await render();
    const select = required(
      document.querySelector<HTMLSelectElement>("#ui-language"),
      "#ui-language"
    );
    expect({
      options: [...select.options].map((option) => option.textContent),
      value: select.value,
    }).toStrictEqual({
      options: ["简体中文", "繁體中文", "English", "日本語"],
      value: "en",
    });
    await act(async () => {
      await Promise.resolve();
      select.value = "ja";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(text(".save-button")).toContain("Save changes");
    await click(".save-button");
    expect(saveSettings).toHaveBeenCalledWith({ uiLanguage: "ja" });
    expect({
      save: text(".save-button")?.includes("設定を保存済み") ?? false,
      alert: text(".settings-alert")?.includes("設定を保存し") ?? false,
      nav: text("nav")?.includes("字幕スタイル") ?? false,
      lang: document.documentElement.lang,
      title: document.title,
    }).toStrictEqual({
      save: true,
      alert: true,
      nav: true,
      lang: "ja",
      title: "Subline · 字幕設定",
    });
  });

  it("keeps the browser preview notice inline without covering settings", async () => {
    environment.extension = false;
    await render("service");
    expect(text(".browser-preview-note")).toContain("Browser preview");
    expect(document.querySelector(".settings-alert")).toBeNull();
  });

  it("shows save feedback outside the scrolling page and dismisses it automatically", async () => {
    await render();
    await click('[aria-label="Enable subtitles"]');
    await click(".save-button");
    expect(saveSettings).toHaveBeenCalledOnce();
    const notice = required(
      document.querySelector(".settings-alert"),
      ".settings-alert"
    );
    expect({
      role: notice.getAttribute("role"),
      text: notice.textContent?.includes("Settings saved") ?? false,
      layerInBody:
        document.querySelector(".alert-layer")?.parentElement === document.body,
      inWorkspace: document.querySelector(".workspace .settings-alert"),
    }).toStrictEqual({
      role: "status",
      text: true,
      layerInBody: true,
      inWorkspace: null,
    });
    await advance(4999);
    const shownUntilLifetime =
      document.querySelector(".settings-alert") === notice;
    await advance(1);
    const closing = notice.classList.contains("is-closing");
    await advance(180);
    expect({
      shownUntilLifetime,
      closing,
      layer: document.querySelector(".alert-layer"),
    }).toStrictEqual({ shownUntilLifetime: true, closing: true, layer: null });
  });

  it("discards edits across pages while keeping the persisted settings intact", async () => {
    await render();
    Object.assign(
      required(document.querySelector<HTMLElement>(".workspace"), ".workspace"),
      { scrollTo: vi.fn<() => void>() }
    );
    await click('[aria-label="Enable subtitles"]');
    await click('input[name="settings-display-mode"][value="true"]');
    await navigate("About");
    expect({
      save: text(".save-button")?.includes("Save changes") ?? false,
      focus: document.activeElement?.tagName,
    }).toStrictEqual({
      save: true,
      focus: "H1",
    });
    await click(".discard-button");
    await navigate("General");
    expect({
      enabled: enabledState(),
      bilingual: document.querySelector<HTMLInputElement>(
        'input[name="settings-display-mode"][value="false"]'
      )?.checked,
      discard: document.querySelector(".discard-button"),
      saveDisabled:
        document.querySelector<HTMLButtonElement>(".save-button")?.disabled,
    }).toStrictEqual({
      enabled: String(stored.enabled),
      bilingual: true,
      discard: null,
      saveDisabled: true,
    });
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("opens a linked section and keeps drafts when browser history changes sections", async () => {
    await render("service");
    expect(text("h1")).toBe("Translation service");
    await act(async () => {
      await Promise.resolve();
      temporaryConsent().click();
    });
    await navigate("General");
    await click('[aria-label="Enable subtitles"]');
    await act(async () => {
      await Promise.resolve();
      window.history.replaceState(null, "", "#service");
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect({
      section: text("h1"),
      temporary: temporaryConsent().checked,
    }).toStrictEqual({ section: "Translation service", temporary: true });
    await click(".discard-button");
    await navigate("General");
    expect(enabledState()).toBe("true");
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("shows an actionable service shortcut with the correct setup state and links the GitHub repository on About", async () => {
    const rows = [
      {
        consent: "",
        model: "test-model",
        setup: true,
        label: "Review caption data consent",
      },
      {
        consent: "https://api.openai.com",
        model: "test-model",
        setup: false,
        label: "Translation service",
      },
      {
        consent: "https://api.openai.com",
        model: "",
        setup: true,
        label: "Finish translation setup",
      },
    ];
    const seen = [];
    for (const { consent, model, setup, label } of rows) {
      stored.providerConsent = consent;
      stored.model = model;
      window.history.replaceState(null, "", location.pathname);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await clear();
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render();
      const shortcut = required(
        document.querySelector<HTMLButtonElement>(".service-shortcut"),
        ".service-shortcut"
      );
      const shown = {
        needsSetup: shortcut.classList.contains("needs-setup"),
        badge: shortcut.querySelector(".setup-badge") !== null,
        label: shortcut.textContent?.includes(label) ?? false,
        service:
          shortcut
            .querySelector(".service-shortcut-value")
            ?.textContent?.includes("OpenAI-compatible") ?? false,
        model:
          shortcut.querySelector(".service-shortcut-model")?.textContent ?? "",
        leadsWhenSetup:
          !setup ||
          document.querySelector(".settings-column")?.firstElementChild ===
            shortcut,
      };
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await act(async () => {
        await Promise.resolve();
        shortcut.click();
      });
      seen.push({
        ...shown,
        opened: text("h1"),
        baseUrl: document.querySelector("#base-url") !== null,
      });
    }
    expect(seen).toStrictEqual(
      rows.map(({ model, setup }) => ({
        needsSetup: setup,
        badge: setup,
        label: true,
        service: true,
        model,
        leadsWhenSetup: true,
        opened: "Translation service",
        baseUrl: true,
      }))
    );
    expect(saveSettings).not.toHaveBeenCalled();
    await navigate("About");
    const repository = document.querySelector<HTMLAnchorElement>(
      'a[aria-label="GitHub repository"]'
    );
    expect({
      href: repository?.getAttribute("href"),
      target: repository?.getAttribute("target"),
      rel: repository?.getAttribute("rel"),
      xLink: document.querySelector('a[href*="x.com"]'),
    }).toStrictEqual({
      href: "https://github.com/weiguangchao/openai-translate-chrome-extension",
      target: "_blank",
      rel: "noreferrer",
      xLink: null,
    });
  });

  it("returns to an invalid Base URL when saving from any section and preserves the draft", async () => {
    const sections = [
      "General",
      "Subtitle style",
      "About",
      "Translation service",
    ];
    const seen = [];
    for (const section of sections) {
      vi.mocked(saveSettings).mockClear();
      stored.baseUrl = DEFAULT_SETTINGS.baseUrl;
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await clear();
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render("service");
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await typeBaseUrl("invalid-url");
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await navigate(section);
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await click(".save-button");
      const input = required(
        document.querySelector<HTMLInputElement>("#base-url"),
        "#base-url"
      );
      const describedBy = required(
        input.getAttribute("aria-describedby"),
        "aria-describedby"
      );
      const rejected = {
        opened: text("h1"),
        value: input.value,
        focused: document.activeElement === input,
        invalid: input.getAttribute("aria-invalid"),
        message:
          text(`[id="${describedBy}"]`)?.includes(
            "Enter a complete Base URL"
          ) ?? false,
        saves: vi.mocked(saveSettings).mock.calls.length,
      };
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await typeBaseUrl("https://corrected.example/v1");
      const corrected = {
        invalid: input.getAttribute("aria-invalid"),
        error: document.querySelector("#base-url-error"),
      };
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await click(".save-button");
      seen.push({
        section,
        rejected,
        corrected,
        saves: vi.mocked(saveSettings).mock.calls.length,
        baseUrl: stored.baseUrl,
      });
    }
    expect(seen).toStrictEqual(
      sections.map((section) => ({
        section,
        rejected: {
          opened: "Translation service",
          value: "invalid-url",
          focused: true,
          invalid: "true",
          message: true,
          saves: 0,
        },
        corrected: { invalid: "false", error: null },
        saves: 1,
        baseUrl: "https://corrected.example/v1",
      }))
    );
  });

  it("does not reset scroll or focus after the hashchange caused by in-app validation navigation", async () => {
    stored.baseUrl = "invalid-url";
    await render();
    await click('[aria-label="Enable subtitles"]');
    const scroll = vi.fn<() => void>();
    required(
      document.querySelector<HTMLElement>(".workspace"),
      ".workspace"
    ).scrollTo = scroll;
    await click(".save-button");
    const input = required(
      document.querySelector<HTMLInputElement>("#base-url"),
      "#base-url"
    );
    expect(document.activeElement).toBe(input);
    scroll.mockClear();
    await act(async () => {
      await Promise.resolve();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(scroll).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(input);
    expect(document.querySelector(".alert-layer")).toBeNull();
  });

  it("shows an invalid URL inline for a connection test without starting a provider request", async () => {
    stored.baseUrl = "invalid-url";
    await render("service");
    await click(".test-button");
    expect({
      error:
        text("#base-url-error")?.includes("Enter a complete Base URL") ?? false,
      focus: document.activeElement?.id,
      badge: text(".connection-badge"),
      layer: document.querySelector(".alert-layer"),
    }).toStrictEqual({
      error: true,
      focus: "base-url",
      badge: "Test failed",
      layer: null,
    });
    expect(apiAction).not.toHaveBeenCalled();
  });

  it("keeps Microsoft consent when the OpenAI caption consent changes", async () => {
    stored.providerConsent =
      "https://api.openai.com,https://edge.microsoft.com";
    await render("service");
    await click(".consent-check input");
    await click(".save-button");
    expect(stored.providerConsent).toBe("https://edge.microsoft.com");
    await click(".consent-check input");
    await click(".save-button");
    expect(new Set(stored.providerConsent.split(","))).toStrictEqual(
      new Set(["https://edge.microsoft.com", "https://api.openai.com"])
    );
  });

  it("keeps a failed settings load visible and retries without presenting unsaved defaults", async () => {
    let finish!: (settings: Settings) => void;
    vi.mocked(loadSettings)
      .mockRejectedValueOnce(new Error("Storage unavailable"))
      .mockImplementationOnce(
        async () =>
          // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
          await new Promise((resolve) => {
            finish = resolve;
          })
      );
    await render();
    expect({
      busy: document.querySelector(".workspace")?.getAttribute("aria-busy"),
      save: document.querySelector(".save-button"),
      provider: document.querySelector("#provider"),
      alert:
        text('[role="alert"]')?.includes("Could not load local settings") ??
        false,
    }).toStrictEqual({
      busy: "false",
      save: null,
      provider: null,
      alert: true,
    });
    await advance(6000);
    expect(text('[role="alert"]')).toContain("Could not load local settings");
    await click(".settings-state button");
    expect({
      busy: document.querySelector(".workspace")?.getAttribute("aria-busy"),
      state: text(".settings-state"),
      alert: document.querySelector('[role="alert"]'),
    }).toStrictEqual({ busy: "true", state: "Loading settings…", alert: null });
    const recovered = { ...stored, targetLanguage: "ko", enabled: false };
    await act(async () => {
      await Promise.resolve();
      finish(recovered);
    });
    expect({
      loads: vi.mocked(loadSettings).mock.calls.length,
      busy: document.querySelector(".workspace")?.getAttribute("aria-busy"),
      state: document.querySelector(".settings-state"),
      target:
        document.querySelector<HTMLSelectElement>("#target-language")?.value,
      enabled: enabledState(),
      save: text(".save-button")?.includes("Settings saved") ?? false,
      saveDisabled:
        document.querySelector<HTMLButtonElement>(".save-button")?.disabled,
      saves: vi.mocked(saveSettings).mock.calls.length,
    }).toStrictEqual({
      loads: 2,
      busy: "false",
      state: null,
      target: "ko",
      enabled: "false",
      save: true,
      saveDisabled: true,
      saves: 0,
    });
  });

  it("records consent for the Provider host only when the viewer ticks it and asks again for a new host", async () => {
    await render("service");
    expect({
      checked: providerConsent().checked,
      host: text(".consent-check")?.includes("api.openai.com") ?? false,
    }).toStrictEqual({
      checked: false,
      host: true,
    });
    await navigate("General");
    await click('[aria-label="Enable subtitles"]');
    await click(".save-button");
    await navigate("Translation service");
    expect({
      consent: stored.providerConsent,
      alert:
        text(".settings-alert")?.includes(
          "Accept the data use notice to translate subtitles"
        ) ?? false,
    }).toStrictEqual({
      consent: "",
      alert: true,
    });
    await act(async () => {
      await Promise.resolve();
      providerConsent().click();
    });
    await click(".save-button");
    expect(stored.providerConsent).toBe("https://api.openai.com");
    await typeBaseUrl("https://other.example/v1");
    expect({
      checked: providerConsent().checked,
      host: text(".consent-check")?.includes("other.example") ?? false,
    }).toStrictEqual({
      checked: false,
      host: true,
    });
  });

  it("shows only a brief connection success alert and gives its replacement a full lifetime", async () => {
    vi.mocked(apiAction)
      .mockResolvedValueOnce("世界充满了美妙的事物。")
      .mockResolvedValueOnce(["model-a", "model-b"]);
    await render("service");
    await click(".test-button");
    expect(apiAction).toHaveBeenLastCalledWith("test", expect.any(Object));
    const notice = required(
      document.querySelector(".settings-alert"),
      ".settings-alert"
    );
    expect({
      alerts: document.querySelectorAll(".settings-alert").length,
      text: notice.textContent,
      result: document.querySelector(".test-result"),
    }).toStrictEqual({
      alerts: 1,
      text: "Connection test passed",
      result: null,
    });
    await advance(4900);
    await click(".fetch-button");
    expect({
      alerts: document.querySelectorAll(".settings-alert").length,
      replaced: document.querySelector(".settings-alert") !== notice,
    }).toStrictEqual({ alerts: 1, replaced: true });
    await advance(300);
    expect(text(".settings-alert")).toContain("Fetched 2 models");
    await advance(4700);
    await advance(180);
    expect(document.querySelector(".settings-alert")).toBeNull();
  });

  it("restarts the lifetime for identical validation errors and allows manual dismissal", async () => {
    vi.mocked(loadSettings).mockResolvedValue({
      ...structuredClone(DEFAULT_SETTINGS),
      provider: "openai",
    });
    await render("service");
    await click(".test-button");
    const first = required(document.querySelector('[role="alert"]'), "alert");
    expect(first.textContent).toContain("Enter an API Key");
    await advance(4900);
    await click(".test-button");
    expect(document.querySelector('[role="alert"]')).not.toBe(first);
    await advance(300);
    expect({
      alert: text('[role="alert"]')?.includes("Enter an API Key") ?? false,
      requests: vi.mocked(apiAction).mock.calls.length,
    }).toStrictEqual({
      alert: true,
      requests: 0,
    });
    await click('[aria-label="Dismiss notification"]');
    await advance(180);
    expect(document.querySelector(".alert-layer")).toBeNull();
    await advance(5000);
    expect(document.querySelector(".alert-layer")).toBeNull();
  });

  it("uses the same dismissible error alert for provider and save failures", async () => {
    vi.mocked(apiAction).mockRejectedValue(
      new Error("The API Key is invalid or expired.")
    );
    vi.mocked(saveSettings).mockRejectedValue(
      new Error("Could not save. Try again.")
    );
    await render("service");
    await click(".test-button");
    expect(text('[role="alert"]')).toContain(
      "The API Key is invalid or expired"
    );
    await navigate("General");
    await click('[aria-label="Enable subtitles"]');
    await click(".save-button");
    expect(document.querySelectorAll(".settings-alert")).toHaveLength(1);
    expect(text('[role="alert"]')).toContain("Could not save. Try again");
    await advance(5000);
    await advance(180);
    expect(document.querySelector(".settings-alert")).toBeNull();
    expect(
      required(
        document.querySelector<HTMLButtonElement>(".save-button"),
        ".save-button"
      ).disabled
    ).toBeFalsy();
  });

  it("keeps saving independent of connection tests and retains a failed result after the alert closes", async () => {
    let finish!: () => void;
    vi.mocked(apiAction).mockImplementationOnce(
      async () =>
        // oxlint-disable-next-line promise/avoid-new -- deferred promise controlled by test
        await new Promise((resolve) => {
          finish = () => {
            resolve("测试译文");
          };
        })
    );
    await render("service");
    expect(text(".save-button")).toContain("Settings saved");
    const statuses = [connectionStatus()];
    await click(".test-button");
    statuses.push(connectionStatus());
    await act(async () => {
      await Promise.resolve();
      finish();
    });
    statuses.push(connectionStatus());
    await navigate("General");
    await click('[aria-label="Enable subtitles"]');
    await click(".save-button");
    await navigate("Translation service");
    statuses.push(connectionStatus());
    vi.mocked(apiAction).mockRejectedValueOnce(
      new Error("Provider unavailable")
    );
    await click(".test-button");
    await advance(5000);
    await advance(180);
    expect(document.querySelector(".settings-alert")).toBeNull();
    statuses.push(connectionStatus());
    expect(text(".save-button")).toContain("Settings saved");
    await typeBaseUrl("https://other.example/v1");
    statuses.push(connectionStatus());
    expect(statuses).toStrictEqual([
      "Not tested this session",
      "Testing…",
      "Test passed",
      "Test passed",
      "Test failed",
      "Not tested this session",
    ]);
  });

  it("resets each subtitle style section independently to its default values", async () => {
    const custom = {
      original: { color: "#FFE3A3", size: 30 },
      translation: { color: "#B8E5CF", size: 28 },
      subtitleGap: 16,
      backgroundOpacity: 80,
    };
    for (const [heading, expected] of [
      ["Source style", { ...custom, original: { color: "#FFFFFF", size: 22 } }],
      [
        "Translation style",
        { ...custom, translation: { color: "#FFFFFF", size: 22 } },
      ],
      [
        "Spacing and background",
        {
          ...custom,
          subtitleGap: DEFAULT_SETTINGS.subtitleGap,
          backgroundOpacity: DEFAULT_SETTINGS.backgroundOpacity,
        },
      ],
    ] as const) {
      stored = { ...stored, ...structuredClone(custom) };
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await remount();
      window.history.replaceState(null, "", "#appearance");
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await render();
      const button = required(
        resetButtonFor(heading),
        `reset button for ${heading}`
      );
      expect(button.textContent?.trim()).toBe("Reset style");
      // oxlint-disable-next-line no-await-in-loop -- steps run in order against shared fake timers
      await act(async () => {
        await Promise.resolve();
        button.click();
      });
      expect(currentStyle()).toStrictEqual(expected);
    }
  });
});
