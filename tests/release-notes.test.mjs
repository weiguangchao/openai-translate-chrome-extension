import { describe, expect, it, vi } from "vitest";

import {
  SUMMARY_INSTRUCTIONS,
  assembleNotes,
  buildSummaryInput,
  completionsUrl,
  countContributors,
  formatSummary,
  readHighlightsResponse,
  releaseEntries,
  releaseHeader,
  summarize,
  summarizeEntries,
} from "../scripts/release-notes.mjs";

const pullRequest = (title, login = "dev", extra = {}) => ({
  title,
  body: "",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  author: { __typename: "User", login, name: null },
  ...extra,
});

const chatResponse = (content, finishReason = "stop", usage = null) => ({
  choices: [{ finish_reason: finishReason, message: { content } }],
  ...(usage ? { usage } : {}),
});

const highlightReply = (commits) =>
  Response.json(
    chatResponse(
      JSON.stringify({
        highlights: [{ label: "A", detail: "B.", commits }],
      })
    )
  );

const emptyReply = async () =>
  await Promise.resolve(Response.json(chatResponse('{"highlights":[]}')));

describe("release notes", () => {
  it("names merge commits and squash commits by their pull request title", () => {
    const entries = releaseEntries(
      [
        {
          sha: "aaaaaaa1",
          subject: "Merge pull request #7 from dev/branch",
          authorName: "Dev",
        },
        {
          sha: "bbbbbbb2",
          subject: "fix(x): old title (#8)",
          authorName: "Dev",
        },
        { sha: "ccccccc3", subject: "chore: direct push", authorName: "Dev" },
      ],
      new Map([
        [7, pullRequest("feat(ui): interface language")],
        [8, pullRequest("fix(x): keep the language (#8)")],
      ])
    );
    expect(entries.map(({ subject }) => subject)).toStrictEqual([
      "feat(ui): interface language (#7)",
      "fix(x): keep the language (#8)",
      "chore: direct push",
    ]);
  });

  it("counts pull request authors and direct pushers without bots or duplicates", () => {
    const entries = releaseEntries(
      [
        { sha: "1", subject: "a (#1)", authorName: "Dev Name" },
        { sha: "2", subject: "b (#2)", authorName: "bot" },
        { sha: "3", subject: "c", authorName: "Dev Name" },
        { sha: "4", subject: "d", authorName: "Other" },
      ],
      new Map([
        [1, pullRequest("a", "dev")],
        [
          2,
          pullRequest("b", "renovate", {
            author: { __typename: "Bot", login: "renovate" },
          }),
        ],
      ])
    );
    expect(countContributors(entries)).toBe(2);
  });

  it("numbers user-facing entries by 1-based position with trimmed pull request prose", () => {
    const entries = releaseEntries(
      [
        { sha: "1", subject: "feat: a (#1)", authorName: "Dev" },
        { sha: "fedcba98", subject: "fix(skills): c", authorName: "Dev" },
        { sha: "abcdef12", subject: "chore: b", authorName: "Dev" },
      ],
      new Map([
        [
          1,
          pullRequest("feat: a", "dev", {
            body: "Why it matters.\n\n![shot](x.png)\n## Verification\nnpm test",
          }),
        ],
      ])
    );
    expect(buildSummaryInput(entries)).toBe(
      "[1] feat: a (#1) [+1 -0, 1 files]\n  > Why it matters.\n[3] chore: b"
    );
  });

  it("builds the chat completions URL from a base URL", () => {
    expect(completionsUrl("https://api.openai.com/v1")).toBe(
      "https://api.openai.com/v1/chat/completions"
    );
    expect(completionsUrl("https://proxy.example.com/v1/// ")).toBe(
      "https://proxy.example.com/v1/chat/completions"
    );
  });

  it("reads valid highlights from a completed chat completions response", () => {
    const highlights = readHighlightsResponse(
      chatResponse(
        JSON.stringify({
          highlights: [
            {
              label: "Interface language ",
              detail: " Choose a language. ",
              commits: [1],
            },
            {
              label: "Faster seeking",
              detail: "Captions land sooner.",
              commits: [2, 3],
            },
          ],
        })
      )
    );
    expect(highlights).toStrictEqual([
      {
        label: "Interface language",
        detail: "Choose a language.",
        commits: [1],
      },
      {
        label: "Faster seeking",
        detail: "Captions land sooner.",
        commits: [2, 3],
      },
    ]);
  });

  it("rejects incomplete or malformed chat completions responses", () => {
    const validBody = JSON.stringify({
      highlights: [{ label: "A", detail: "B", commits: [1] }],
    });
    expect(
      readHighlightsResponse(chatResponse(validBody, "length"))
    ).toBeNull();
    expect(readHighlightsResponse(chatResponse("not json"))).toBeNull();
    expect(readHighlightsResponse(chatResponse(JSON.stringify({})))).toBeNull();
    expect(
      readHighlightsResponse(
        chatResponse(
          JSON.stringify({
            highlights: [{ label: "A", detail: "B", commits: [] }],
          })
        )
      )
    ).toBeNull();
    expect(
      readHighlightsResponse(
        chatResponse(
          JSON.stringify({
            highlights: [{ label: "A", detail: "B", commits: ["#1"] }],
          })
        )
      )
    ).toBeNull();
  });

  it("calls the OpenAI-compatible chat completions API with JSON mode", async () => {
    const payload = chatResponse(
      JSON.stringify({
        highlights: [
          {
            label: "Interface language",
            detail: "Choose a language.",
            commits: [1],
          },
        ],
      }),
      "stop",
      { prompt_tokens: 120, completion_tokens: 30 }
    );
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: vi.fn().mockResolvedValue(payload),
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = await summarize(
        "[1] feat(ui): interface language (#176)",
        {
          baseUrl: "https://api.example.com/v1/",
          apiKey: "sk-test-key",
          model: "gpt-4o-mini",
        },
        fetchMock
      );
      expect(result).toStrictEqual([
        {
          label: "Interface language",
          detail: "Choose a language.",
          commits: [1],
        },
      ]);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [[url, init]] = fetchMock.mock.calls;
      expect({
        url,
        method: init.method,
        headers: init.headers,
        body: JSON.parse(init.body),
      }).toStrictEqual({
        url: "https://api.example.com/v1/chat/completions",
        method: "POST",
        headers: {
          Authorization: "Bearer sk-test-key",
          "Content-Type": "application/json",
        },
        body: {
          model: "gpt-4o-mini",
          response_format: { type: "json_object" },
          messages: [
            { role: "system", content: SUMMARY_INSTRUCTIONS },
            {
              role: "user",
              content:
                "Choose highlights as JSON from these commits:\n[1] feat(ui): interface language (#176)",
            },
          ],
        },
      });
    } finally {
      logSpy.mockRestore();
    }
  });

  it("throws on missing API config or non-OK HTTP responses", async () => {
    await expect(
      summarize("[1] feat: a", { baseUrl: "", apiKey: "k", model: "m" })
    ).rejects.toThrow("OPENAI_BASE_URL");
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      statusText: "Unauthorized",
      text: vi.fn().mockResolvedValue("invalid key"),
    });
    await expect(
      summarize(
        "[1] feat: a",
        { baseUrl: "https://api.example.com/v1", apiKey: "bad", model: "m" },
        fetchMock
      )
    ).rejects.toThrow("401 Unauthorized: invalid key");
  });

  it("retries failed or unusable summaries and throws once attempts run out", async () => {
    const entries = [{ sha: "a", subject: "feat: a", authorName: "dev" }];
    const config = {
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "m",
    };
    const replies = [
      new Response("busy", { status: 503 }),
      highlightReply(["[1]"]),
      highlightReply([1]),
    ];
    const recovering = async () => await Promise.resolve(replies.shift());
    const summary = await summarizeEntries(entries, config, recovering, 0);
    expect(summary).toBe("- **A.** B.");
    expect(replies).toHaveLength(0);

    let calls = 0;
    const failing = async () => {
      calls += 1;
      return await Promise.resolve(highlightReply([99]));
    };
    await expect(summarizeEntries(entries, config, failing, 0)).rejects.toThrow(
      "unusable highlights"
    );
    expect(calls).toBe(3);
  });

  it("accepts an empty selection for later releases but not the first", async () => {
    const entries = [{ sha: "a", subject: "feat: a", authorName: "dev" }];
    const config = {
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "m",
    };
    const later = await summarizeEntries(entries, config, emptyReply, 0);
    expect(later).toBe("");
    await expect(
      summarizeEntries(
        entries,
        { ...config, firstRelease: true },
        emptyReply,
        0
      )
    ).rejects.toThrow("unusable highlights");
  });

  it("tells the model when there is no earlier version", async () => {
    const prompts = [];
    const fetchMock = async (_url, init) => {
      prompts.push(init.body);
      return await Promise.resolve(
        Response.json(chatResponse('{"highlights":[]}'))
      );
    };
    const config = {
      baseUrl: "https://api.example.com/v1",
      apiKey: "k",
      model: "m",
    };
    await summarize(
      "[1] feat: a",
      { ...config, firstRelease: true },
      fetchMock
    );
    await summarize("[1] feat: a", config, fetchMock);
    expect(prompts[0]).toContain("This is the first release");
    expect(prompts[1]).not.toContain("This is the first release");
  });

  it("formats highlights and counts uncovered fixes and performance work", () => {
    const entries = [
      "feat: a",
      "perf: b",
      "fix: c",
      "fix(x): d",
      "chore: e",
      "fix(skills,ci): f",
      "fix(ci,ui): g",
    ].map((subject) => ({ subject }));
    const highlights = [
      {
        label: "Interface language.",
        detail: "Choose a language.",
        commits: [1],
      },
      {
        label: "Faster seeking",
        detail: "Captions land sooner.",
        commits: [2],
      },
    ];
    expect(formatSummary(entries, highlights)).toBe(
      "- **Interface language.** Choose a language.\n- **Faster seeking.** Captions land sooner.\n\n### Plus 3 more bug fixes."
    );
    expect(formatSummary(entries, [])).toBe(
      "**4 bug fixes and performance improvements.**"
    );
    expect(formatSummary([{ subject: "perf: a" }], [])).toBe(
      "**1 performance improvement.**"
    );
    expect(formatSummary([{ subject: "chore: docs" }], [])).toBe("");
  });

  it("caps highlights at seven and returns null when citing unknown or internal commits", () => {
    const entries = [
      { subject: "feat: a" },
      { subject: "fix(skills): internal" },
    ];
    expect(
      formatSummary(entries, [{ label: "A", detail: "B", commits: [99] }])
    ).toBeNull();
    expect(
      formatSummary(entries, [{ label: "A", detail: "B", commits: [2] }])
    ).toBeNull();
    const eight = Array.from({ length: 8 }, (_, index) => ({
      label: `Item ${index + 1}`,
      detail: "Detail.",
      commits: [1],
    }));
    const formatted = formatSummary(entries, eight);
    expect(formatted.split("\n")).toHaveLength(7);
  });

  it("puts the header first and folds the full changelog", () => {
    expect(releaseHeader("v0.1.5", 21, 1)).toBe(
      "**v0.1.5** · 21 changes from 1 contributor"
    );
    expect(
      assembleNotes("**v0.1.5**", "- **A.** B", "## What's Changed\n")
    ).toBe(
      "**v0.1.5**\n\n- **A.** B\n\n<details>\n<summary>Full changelog</summary>\n\n## What's Changed\n\n</details>\n"
    );
  });
});
