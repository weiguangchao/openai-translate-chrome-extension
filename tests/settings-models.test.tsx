import { act } from "react";
import { createRoot } from "react-dom/client";
import type { Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_SETTINGS } from "../src/shared/settings";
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

vi.mock(import("../src/shared/storage"), () => ({
  isExtension: true,
  allowApiHost: vi.fn<typeof allowApiHost>(),
  apiAction: vi.fn<typeof apiAction>(),
  loadCachedModels: vi.fn<typeof loadCachedModels>(),
  loadSettings: vi.fn<typeof loadSettings>(),
  saveCachedModels: vi.fn<typeof saveCachedModels>(),
  saveSettings: vi.fn<typeof saveSettings>(),
}));

const options = () =>
  [...document.querySelectorAll<HTMLOptionElement>("#model option")].map(
    (option) => option.value
  );

const fetchModels = async () => {
  await act(async () => {
    await Promise.resolve();
    required(
      document.querySelector<HTMLButtonElement>(".fetch-button"),
      ".fetch-button"
    ).click();
  });
};

const edit = async (id: string, value: string) => {
  await act(async () => {
    await Promise.resolve();
    const input = required(document.querySelector(`#${id}`), `#${id}`);
    if (!(input instanceof HTMLInputElement)) {
      throw new TypeError(`Expected input #${id}`);
    }
    setInputValue(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

describe("settings model selection", () => {
  let root: Root;
  let settings: Settings;

  const render = async () => {
    await act(async () => {
      await Promise.resolve();
      root.render(<App />);
    });
  };

  beforeEach(() => {
    vi.resetAllMocks();
    window.history.replaceState(null, "", "#service");
    settings = {
      ...structuredClone(DEFAULT_SETTINGS),
      provider: "openai",
      apiKey: "test-key",
      model: "chosen-model",
    };
    vi.mocked(loadSettings).mockImplementation(async () => {
      await Promise.resolve();
      return structuredClone(settings);
    });
    vi.mocked(loadCachedModels).mockResolvedValue(["cached-a", "cached-b"]);
    vi.mocked(saveCachedModels).mockResolvedValue(undefined);
    vi.mocked(allowApiHost).mockResolvedValue(undefined);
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
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("restores the cached list and keeps the selected model without requesting the provider", async () => {
    await render();
    expect(options()).toStrictEqual([
      "",
      "chosen-model",
      "cached-a",
      "cached-b",
    ]);
    expect(
      required(document.querySelector<HTMLSelectElement>("#model"), "#model")
        .value
    ).toBe("chosen-model");
    expect(apiAction).not.toHaveBeenCalled();
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("updates each successful refresh immediately and requests model-cache persistence", async () => {
    vi.mocked(apiAction)
      .mockResolvedValueOnce(["model-a", "model-b"])
      .mockResolvedValueOnce(["model-a", "model-c"]);
    await render();
    await fetchModels();
    const firstOptions = options();
    expect(saveCachedModels).toHaveBeenLastCalledWith(settings, [
      "model-a",
      "model-b",
    ]);
    await fetchModels();
    expect(saveCachedModels).toHaveBeenLastCalledWith(settings, [
      "model-a",
      "model-c",
    ]);
    expect({
      firstOptions,
      secondOptions: options(),
      cacheCalls: vi.mocked(saveCachedModels).mock.calls.length,
      apiCalls: vi.mocked(apiAction).mock.calls.length,
    }).toStrictEqual({
      firstOptions: ["", "chosen-model", "model-a", "model-b"],
      secondOptions: ["", "chosen-model", "model-a", "model-c"],
      cacheCalls: 2,
      apiCalls: 2,
    });
    expect(saveSettings).not.toHaveBeenCalled();
  });

  it("reloads the matching cache when the provider URL or API key changes", async () => {
    vi.mocked(loadCachedModels).mockImplementation(async (provider) => {
      await Promise.resolve();
      if (provider.baseUrl !== settings.baseUrl) {
        return ["other-provider"];
      }
      return provider.apiKey === settings.apiKey
        ? ["original-account"]
        : ["other-account"];
    });
    await render();
    await edit("api-key", "other-key");
    expect(options()).toStrictEqual(["", "chosen-model", "other-account"]);
    await edit("base-url", "https://other.example/v1");
    expect(options()).toStrictEqual(["", "chosen-model", "other-provider"]);
    await edit("base-url", settings.baseUrl);
    await edit("api-key", settings.apiKey);
    expect(options()).toStrictEqual(["", "chosen-model", "original-account"]);
    expect(apiAction).not.toHaveBeenCalled();
  });

  it("does not let a slow cache read overwrite a freshly fetched list", async () => {
    let resolveCache!: (ids: string[]) => void;
    vi.mocked(loadCachedModels).mockReturnValueOnce(
      // oxlint-disable-next-line promise/avoid-new -- deferred cache promise resolved by test
      new Promise((resolve) => {
        resolveCache = resolve;
      })
    );
    vi.mocked(apiAction).mockResolvedValue(["fresh-model"]);
    await render();
    await fetchModels();
    await act(async () => {
      await Promise.resolve();
      resolveCache(["stale-model"]);
    });
    expect(options()).toStrictEqual(["", "chosen-model", "fresh-model"]);
  });

  it("retains the last successful list after a failed refresh", async () => {
    vi.mocked(apiAction).mockRejectedValue(new Error("API request failed."));
    await render();
    await fetchModels();
    expect(options()).toStrictEqual([
      "",
      "chosen-model",
      "cached-a",
      "cached-b",
    ]);
    expect(saveCachedModels).not.toHaveBeenCalled();
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(
      "API request failed."
    );
  });

  it("keeps fetched models usable but reports that persistence failed", async () => {
    vi.mocked(apiAction).mockResolvedValue(["fresh-model"]);
    vi.mocked(saveCachedModels).mockRejectedValue(
      new Error(
        "Models were fetched but could not be cached locally. Try again."
      )
    );
    await render();
    await fetchModels();
    expect(options()).toStrictEqual(["", "chosen-model", "fresh-model"]);
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "could not be cached locally"
    );
    expect(
      required(
        document.querySelector<HTMLButtonElement>(".fetch-button"),
        ".fetch-button"
      ).disabled
    ).toBeFalsy();
  });

  it("offers only the OpenAI-compatible service and requires its API key on a fresh install", async () => {
    settings = structuredClone(DEFAULT_SETTINGS);
    await render();
    expect(document.querySelector('input[name="provider"]')).toBeNull();
    expect(document.querySelector("#base-url")).not.toBeNull();
    expect(document.querySelector("#api-key")).not.toBeNull();
    await act(async () => {
      await Promise.resolve();
      required(
        document.querySelector<HTMLButtonElement>(".test-button"),
        ".test-button"
      ).click();
    });
    expect(apiAction).not.toHaveBeenCalled();
    expect(
      document.querySelector('[aria-label="Connection test"]')?.textContent
    ).toBe("Not configured");
  });

  it("requires a fresh connection test after the Base URL changes away and back", async () => {
    vi.mocked(apiAction).mockResolvedValue("译文");
    await render();
    await act(async () => {
      await Promise.resolve();
      required(
        document.querySelector<HTMLButtonElement>(".test-button"),
        ".test-button"
      ).click();
    });
    expect(
      document.querySelector('[aria-label="Connection test"]')?.textContent
    ).toBe("Test passed");
    await edit("base-url", "https://other.example/v1");
    await edit("base-url", settings.baseUrl);
    expect(
      document.querySelector('[aria-label="Connection test"]')?.textContent
    ).toBe("Not tested this session");
    expect(apiAction).toHaveBeenCalledOnce();
  });
});
