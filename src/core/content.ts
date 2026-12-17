import { setUiLanguage } from "../shared/i18n";
import type { PageStatus, SettingsUpdated } from "../shared/messages";
import type { PublicSettings } from "../shared/settings";
import { ExtensionConnection } from "./connection";
import { CaptionController } from "./controller";
import type { PlatformFactory } from "./platform";

export const startContentScript = (createPlatform: PlatformFactory): void => {
  let controller: CaptionController | undefined;
  let pageActive = true;
  let generation = 0;
  let pageStatus: PageStatus = "waiting";
  const statusPorts = new Set<chrome.runtime.Port>();
  const lifecycle: { onInvalidated?: () => void } = {};
  const connection = new ExtensionConnection(() => {
    lifecycle.onInvalidated?.();
  });

  const publishStatus = (status: PageStatus): void => {
    if (pageStatus === status) {
      return;
    }
    pageStatus = status;
    for (const port of statusPorts) {
      try {
        port.postMessage(status);
      } catch {
        statusPorts.delete(port);
      }
    }
  };

  const clearController = (): void => {
    generation += 1;
    controller?.destroy();
    controller = undefined;
    publishStatus("waiting");
  };

  const start = (settings: PublicSettings): void => {
    setUiLanguage(settings.uiLanguage);
    controller = new CaptionController(
      createPlatform,
      settings,
      connection,
      publishStatus
    );
  };

  const loadSettings = async (): Promise<void> => {
    const requestedGeneration = generation;
    try {
      const response = await connection.sendMessage<PublicSettings>({
        type: "settings",
      });
      if (
        pageActive &&
        requestedGeneration === generation &&
        connection.active &&
        response?.ok === true &&
        !controller
      ) {
        start(response.data);
      }
    } catch {
      // Ignore transient startup errors.
    }
  };

  const onConnect = (port: chrome.runtime.Port): void => {
    if (port.name !== "page-status") {
      return;
    }
    if (!pageActive || !connection.active) {
      port.disconnect();
      return;
    }
    statusPorts.add(port);
    port.onDisconnect.addListener(() => {
      statusPorts.delete(port);
    });
    port.postMessage(pageStatus);
  };

  const onMessage = (message: Partial<SettingsUpdated>): void => {
    if (!pageActive || !connection.active) {
      return;
    }
    if (message.type === "settings-updated" && message.settings) {
      setUiLanguage(message.settings.uiLanguage);
      if (controller) {
        controller.update(message.settings);
      } else {
        start(message.settings);
      }
    }
  };

  const onPageHide = (): void => {
    pageActive = false;
    clearController();
  };

  const onPageShow = (event: PageTransitionEvent): void => {
    if (event.persisted && connection.active) {
      pageActive = true;
      void loadSettings();
    }
  };

  lifecycle.onInvalidated = () => {
    pageActive = false;
    clearController();
    window.removeEventListener("pagehide", onPageHide);
    window.removeEventListener("pageshow", onPageShow);
  };

  if (connection.active) {
    chrome.runtime.onMessage.addListener(onMessage);
    chrome.runtime.onConnect.addListener(onConnect);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    void loadSettings();
  }
};
