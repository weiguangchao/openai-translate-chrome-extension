import { describe, expect, it } from "vitest";

import { platformForUrl } from "../src/shared/platforms";

describe("platform registry", () => {
  it("recognizes registered sites and rejects lookalike or insecure hosts", () => {
    expect(
      [
        "https://www.youtube.com/watch?v=1",
        "https://m.youtube.com/",
        "https://x.com/NASA/status/1",
        "https://twitter.com/NASA",
      ].map(platformForUrl)
    ).toStrictEqual(["youtube", "youtube", "x", "x"]);
    for (const url of [
      "http://www.youtube.com/",
      "https://notyoutube.com/",
      "https://youtube.com.evil.example/",
      "https://box.com/",
      "https://x.com.evil.example/",
      "http://x.com/",
      "chrome-extension://extension-id/popup.html",
      "not a url",
      undefined,
    ]) {
      expect(platformForUrl(url)).toBeUndefined();
    }
  });
});
