import React from "react";
import ReactDOM from "react-dom/client";

import { setUiLanguage, t, uiLanguage } from "./shared/i18n";
import { loadUiLanguage } from "./shared/storage";
import { App } from "./ui/app";
import { Popup } from "./ui/popup";

import "./ui/styles.css";

const popup = location.pathname.endsWith("popup.html");

void loadUiLanguage()
  .then(setUiLanguage)
  .catch(() => {
    // Fall back to default UI language.
  })
  .finally(() => {
    document.documentElement.lang = uiLanguage();
    if (popup) {
      document.title = t(
        "Subline 双语字幕",
        "Subline bilingual subtitles",
        "Subline 雙語字幕",
        "Subline バイリンガル字幕"
      );
    }
    const root = document.querySelector("#root");
    if (root) {
      ReactDOM.createRoot(root).render(
        <React.StrictMode>{popup ? <Popup /> : <App />}</React.StrictMode>
      );
    }
  });
