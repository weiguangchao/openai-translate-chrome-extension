import { afterEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SETTINGS,
  STORAGE_KEY,
  settingsPatch,
  publicSettings,
} from "../src/shared/settings";
import type { Settings } from "../src/shared/settings";
import { extensionStorage } from "./fixtures/extension-storage";

const saved = {
  ...DEFAULT_SETTINGS,
  apiKey: "sk-private-key",
  model: "model",
  subtitleGap: 16,
};

const openStorage = async (previous?: Map<string, unknown>) => {
  const { stored, local, onChanged } = extensionStorage(previous);
  vi.stubGlobal("chrome", {
    runtime: { id: "extension-id" },
    storage: { local, onChanged },
  });
  vi.resetModules();
  return { stored, ...(await import("../src/shared/storage")) };
};

describe("settings storage", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  it("reads malformed original and translation styles using defaults without losing other settings", async () => {
    const { stored, loadSettings } = await openStorage();
    for (const kind of ["original", "translation"] as const) {
      for (const style of [
        { color: ["#123456"] },
        { color: { toString: null } },
        null,
        { size: "32" },
      ]) {
        stored.set(STORAGE_KEY, {
          ...DEFAULT_SETTINGS,
          model: "kept-model",
          [kind]: style,
        });
        // oxlint-disable-next-line no-await-in-loop -- sequential test step
        await expect(loadSettings()).resolves.toStrictEqual({
          ...DEFAULT_SETTINGS,
          model: "kept-model",
        });
      }
      const style = { color: "#123456", size: 32 };
      stored.set(STORAGE_KEY, {
        ...DEFAULT_SETTINGS,
        model: "kept-model",
        [kind]: style,
      });
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(loadSettings()).resolves.toStrictEqual({
        ...DEFAULT_SETTINGS,
        model: "kept-model",
        [kind]: style,
      });
    }
  });

  it("stores the API key encrypted and reads it back in a new extension context", async () => {
    const { stored, saveSettings } = await openStorage();
    await saveSettings(saved);
    expect(JSON.stringify([...stored])).not.toContain(saved.apiKey);
    vi.resetModules();
    const reopened = await import("../src/shared/storage");
    await expect(reopened.loadSettings()).resolves.toStrictEqual(saved);
  });

  it("encrypts a plaintext API key saved by an earlier version when it is first read", async () => {
    const { stored, loadSettings } = await openStorage();
    stored.set(STORAGE_KEY, saved);
    await expect(loadSettings()).resolves.toStrictEqual(saved);
    expect(JSON.stringify([...stored])).not.toContain(saved.apiKey);
    await expect(loadSettings()).resolves.toStrictEqual(saved);
  });

  it("reads an API key encrypted under a lost device key as unset and keeps the other settings", async () => {
    const first = await openStorage();
    await first.saveSettings(saved);
    const other = await openStorage(first.stored);
    await expect(other.loadSettings()).resolves.toStrictEqual({
      ...saved,
      apiKey: "",
    });
  });

  it("preserves independent edits from stale drafts and serializes writes across contexts", async () => {
    const first = await openStorage();
    await first.saveSettings(saved);
    const draft = await first.loadSettings();
    vi.resetModules();
    const second = await import("../src/shared/storage");
    await second.saveSettings({ enabled: false });
    await first.saveSettings(
      settingsPatch(draft, {
        ...draft,
        translation: { ...draft.translation, size: 32 },
      })
    );
    await expect(first.loadSettings()).resolves.toMatchObject({
      enabled: false,
      translation: { size: 32 },
    });
    await Promise.all([
      first.saveSettings({ original: { color: "#123456" } }),
      second.saveSettings({ original: { size: 30 }, targetLanguage: "ja" }),
    ]);
    await expect(first.loadSettings()).resolves.toMatchObject({
      enabled: false,
      original: { color: "#123456", size: 30 },
      translation: { size: 32 },
      targetLanguage: "ja",
      apiKey: saved.apiKey,
    });
    await Promise.all([
      first.saveSettings({ targetLanguage: "en" }),
      second.saveSettings({ targetLanguage: "zh-TW" }),
    ]);
    await expect(first.loadSettings()).resolves.toMatchObject({
      targetLanguage: "zh-TW",
    });
    expect(JSON.stringify([...first.stored])).not.toContain(saved.apiKey);
  });

  it("defaults a fresh install to an unconfigured OpenAI-compatible service", async () => {
    const { loadSettings } = await openStorage();
    const settings = await loadSettings();
    expect(settings.provider).toBe("openai");
    expect(settings.apiKey).toBe("");
    expect(
      publicSettings({ ...settings, providerConsent: "https://api.openai.com" })
        .configured
    ).toBeFalsy();
  });

  it("preserves legacy OpenAI configuration with plaintext or encrypted keys across saves", async () => {
    for (const kind of ["plaintext", "encrypted"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      const storage = await openStorage();
      const configured: Settings = {
        ...saved,
        provider: "openai",
        providerConsent: "https://api.openai.com",
      };
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await storage.saveSettings(configured);
      const legacy: unknown = storage.stored.get(STORAGE_KEY);
      if (legacy === null || typeof legacy !== "object") {
        throw new Error("Missing saved settings");
      }
      Reflect.deleteProperty(legacy, "provider");
      if (kind === "plaintext") {
        Reflect.set(legacy, "apiKey", saved.apiKey);
      }
      storage.stored.set(STORAGE_KEY, legacy);
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      const loaded = await storage.loadSettings();
      expect(loaded).toStrictEqual(configured);
      expect(publicSettings(loaded).configured).toBeTruthy();
      // oxlint-disable-next-line no-await-in-loop -- sequential test step
      await expect(
        storage.saveSettings({ subtitleGap: 8 })
      ).resolves.toMatchObject({
        provider: "openai",
        apiKey: saved.apiKey,
        model: saved.model,
        providerConsent: configured.providerConsent,
      });
      expect(JSON.stringify([...storage.stored])).not.toContain(saved.apiKey);
    }
  });

  it("moves settings saved with Microsoft selected to the OpenAI-compatible service", async () => {
    const { loadSettings, saveSettings } = await openStorage();
    await saveSettings({
      ...saved,
      provider: "microsoft",
      providerConsent: "https://edge.microsoft.com",
    });
    const loaded = await loadSettings();
    expect(loaded).toMatchObject({
      provider: "openai",
      apiKey: saved.apiKey,
      model: saved.model,
      providerConsent: "",
    });
    expect(publicSettings(loaded).configured).toBeFalsy();
  });

  it("requests Microsoft host access when OpenAI uses it as a temporary translator", async () => {
    const { allowApiHost } = await openStorage();
    const request = vi
      .fn<(permissions: chrome.permissions.Permissions) => Promise<boolean>>()
      .mockResolvedValue(true);
    vi.stubGlobal("chrome", { ...chrome, permissions: { request } });
    await allowApiHost({
      ...DEFAULT_SETTINGS,
      provider: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "key",
      model: "model",
      providerConsent: "https://api.example.com,https://edge.microsoft.com",
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      origins: ["https://api.example.com/*", "https://edge.microsoft.com/*"],
    });
    request.mockClear();
    await allowApiHost({
      ...DEFAULT_SETTINGS,
      provider: "openai",
      baseUrl: "https://api.example.com/v1",
      apiKey: "key",
      model: "model",
      providerConsent: "https://api.example.com",
    });
    expect(request).toHaveBeenCalledExactlyOnceWith({
      origins: ["https://api.example.com/*"],
    });
  });
});
