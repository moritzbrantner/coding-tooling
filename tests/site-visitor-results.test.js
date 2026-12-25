import { describe, expect, test } from "bun:test";

import { createGithubTransport } from "../site/github-transport.js";
import {
  findingMeaning,
  measurements,
  requestFailure,
  verdict,
  workInstruction,
  workNextStep,
} from "../site/plain-language.js";
import { createSavedResults } from "../site/saved-results.js";

const API = "https://api.github.com/repos/example/repo";
const revision = "a".repeat(40);
const treeUrl = `${API}/git/trees/${revision}?recursive=1`;
const rawUrl = (path) => `https://raw.githubusercontent.com/example/repo/${revision}/${path}`;

function transportFor(responses) {
  const requests = [];
  const transport = createGithubTransport({
    fetchImpl: async (url) => {
      requests.push(url);
      const reply = responses[url];
      if (!reply) {
        throw new Error(`Unexpected request: ${url}`);
      }
      return reply();
    },
  });
  return { ...transport, requests };
}

const tree = (entry) => () =>
  Response.json({ tree: [{ type: "blob", mode: "100644", sha: "blob-1", ...entry }] });

describe("anonymous GitHub transport", () => {
  test("reads file contents at an exact revision without spending API requests", async () => {
    const path = "docs/ä b#1.txt";
    const { fetch, state, requests } = transportFor({
      [treeUrl]: tree({ path }),
      [rawUrl("docs/%C3%A4%20b%231.txt")]: () => new Response("grüße"),
    });

    await fetch(treeUrl);
    const blob = await (await fetch(`${API}/git/blobs/blob-1`)).json();

    expect(blob.encoding).toBe("base64");
    expect(Buffer.from(blob.content, "base64").toString("utf8")).toBe("grüße");
    expect(state.apiRequests).toBe(1);
    expect(requests).toHaveLength(2);
  });

  test("uses the API for symlinks and when the raw file cannot be read", async () => {
    const blobUrl = `${API}/git/blobs/blob-1`;
    const reply = () => Response.json({ encoding: "base64", content: "eA==" });
    const symlink = transportFor({
      [treeUrl]: tree({ path: "link", mode: "120000" }),
      [blobUrl]: reply,
    });
    await symlink.fetch(treeUrl);
    expect((await symlink.fetch(blobUrl)).ok).toBeTrue();

    const failing = transportFor({
      [treeUrl]: tree({ path: "file" }),
      [rawUrl("file")]: () => new Response("", { status: 503 }),
      [blobUrl]: reply,
    });
    await failing.fetch(treeUrl);
    expect((await failing.fetch(blobUrl)).ok).toBeTrue();
    expect(failing.state.apiRequests).toBe(2);
  });

  test("passes a missing published file through as 404", async () => {
    const { fetch, state } = transportFor({
      "https://raw.githubusercontent.com/example/repo/score-history/history.json": () =>
        new Response("", { status: 404 }),
    });
    const response = await fetch(`${API}/contents/history.json?ref=score-history`);
    expect(response.status).toBe(404);
    expect(state.apiRequests).toBe(0);
  });

  test("records the hourly limit and stops asking", async () => {
    const { fetch, state, requests } = transportFor({
      [API]: () =>
        new Response("{}", {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1798235817" },
        }),
    });
    await fetch(API);
    expect((await fetch(API)).status).toBe(403);
    expect(requests).toHaveLength(1);
    expect(state.limited).toBeTrue();
    expect(state.resetAt).toBe(new Date(1_798_235_817_000).toISOString());
  });

  test("does not mistake a forbidden resource for the hourly limit", async () => {
    const { fetch, state } = transportFor({
      [API]: () => new Response("{}", { status: 403, headers: { "x-ratelimit-remaining": "40" } }),
    });
    await fetch(API);
    expect(state.limited).toBeFalse();
  });
});

function memoryStorage(capacity = Number.POSITIVE_INFINITY) {
  const values = new Map();
  return {
    get length() {
      return values.size;
    },
    key: (index) => [...values.keys()][index] ?? null,
    getItem: (key) => values.get(key) ?? null,
    removeItem: (key) => values.delete(key),
    setItem(key, value) {
      if (!values.has(key) && values.size >= capacity) {
        throw new Error("QuotaExceededError");
      }
      values.set(key, value);
    },
  };
}

function savedIn(storage, options = {}) {
  let minute = 0;
  return createSavedResults(storage, {
    ...options,
    now: () => new Date(Date.UTC(2026, 0, 1, 0, minute++)),
  });
}

describe("saved results", () => {
  test("finds a result regardless of case and keeps kinds apart", () => {
    const saved = savedIn(memoryStorage());
    saved.save("analysis", "Example/Repo", { id: 1 });
    expect(saved.read("analysis", "example/repo")?.value).toEqual({ id: 1 });
    expect(saved.read("next-work", "example/repo")).toBeNull();
  });

  test("drops the oldest results over the limit and when storage is full", () => {
    for (const saved of [
      savedIn(memoryStorage(), { limit: 2 }),
      savedIn(memoryStorage(2), { limit: 8 }),
    ]) {
      for (const name of ["a/a", "b/b", "c/c"]) {
        expect(saved.save("analysis", name, { name })).toBeTrue();
      }
      expect(saved.entries("analysis").map((entry) => entry.name)).toEqual(["c/c", "b/b"]);
    }
  });

  test("works without browser storage", () => {
    const saved = savedIn(null);
    expect(saved.save("analysis", "a/a", {})).toBeFalse();
    expect(saved.read("analysis", "a/a")).toBeNull();
    expect(saved.entries("analysis")).toEqual([]);
  });
});

describe("plain-language results", () => {
  test("says how many problems there are and when the check was partial", () => {
    const summary = { findingCount: 3, highPriorityFindingCount: 1, status: "needs-attention" };
    expect(verdict({ summary })).toBe("1 urgent problem found, and 2 smaller ones.");
    expect(verdict({ summary: { ...summary, status: "incomplete" } })).toContain(
      "there may be more",
    );
    expect(
      verdict({ summary: { findingCount: 0, highPriorityFindingCount: 0, status: "ready" } }),
    ).toBe("No problems found.");
  });

  test("explains the hourly limit with the reset time", () => {
    const now = new Date("2026-01-01T10:00:00Z");
    const failure = requestFailure({
      error: new Error("rejected"),
      limit: { limited: true, resetAt: "2026-01-01T10:14:00Z" },
      now,
    });
    expect(failure.kind).toBe("limited");
    expect(failure.text).toContain("in 14 minutes");
  });

  test("tells a missing repository from a missing connection", () => {
    const missing = requestFailure({
      error: new Error("Repository not found."),
      repository: "example/none",
    });
    expect(missing.title).toBe("No public repository named example/none");
    expect(requestFailure({ error: new TypeError("Failed to fetch") }).kind).toBe("offline");
  });

  test("lists missing measurements instead of showing them as zero", () => {
    const { measured, missing } = measurements({
      testCoverage: {
        status: "incomplete",
        freshness: "stale",
        lines: { covered: 1, total: 4 },
        functions: null,
      },
    });
    expect(measured).toEqual([
      expect.objectContaining({
        name: "Lines run by tests",
        value: "1 of 4 (25%)",
        state: "Measured for an older version",
      }),
    ]);
    expect(missing).toContain("functions run by tests");
  });

  test("explains known findings and leaves others to the analyzer's words", () => {
    const finding = {
      id: "REMOTE-TEST-001-ABC",
      title: "@x/core: No structural test files detected",
    };
    expect(findingMeaning(finding)?.title).toBe("No tests found in @x/core");
    expect(findingMeaning({ id: "REMOTE-ENV-008", title: "Conflict" })).toBeNull();
  });

  test("names the next action for open work", () => {
    const pull = { kind: "pull-request", signals: ["ready-for-review"], ci: { status: "failing" } };
    expect(workInstruction(pull)).toBe("Fix the failing checks of pull request");
    expect(
      workNextStep({
        nextStep: { kind: "checklist-item", text: "<!-- x -->[Update `a`](../pull/1)" },
      }),
    ).toBe("Next open box: Update a");
  });
});
