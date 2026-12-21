import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyRepositoryHygiene,
  fleetRepositoryHygiene,
  planRepositoryHygiene,
  type PullRequestRecord,
  type RepositoryHygieneReport,
  repositoryHygiene,
} from "../src/repository-hygiene.ts";
import type { CommandResult } from "../src/shared.ts";

const REPO = "example/hygiene";
const environment = {
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
};
const saved: Record<string, string | undefined> = {};
let scratch: string;

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

function commit(cwd: string, file: string, content = file): string {
  writeFileSync(join(cwd, file), content);
  git(cwd, "add", file);
  git(cwd, "commit", "-q", "-m", file);
  return git(cwd, "rev-parse", "HEAD");
}

type Fixture = {
  root: string;
  origin: string;
  worktrees: Record<string, string>;
  tips: Record<string, string>;
  open: PullRequestRecord[];
  merged: Record<string, PullRequestRecord[]>;
  external: string;
};

function pr(number: number, head: string, oid: string, base = "main"): PullRequestRecord {
  return { number, headRefName: head, headRefOid: oid, baseRefName: base };
}

/** A clone with one branch per scenario; origin is a local bare repository. */
function fixture(name: string): Fixture {
  const base = join(scratch, name);
  mkdirSync(base, { recursive: true });
  const origin = join(base, "origin.git");
  git(base, "init", "-q", "--bare", "-b", "main", origin);
  const seed = join(base, "seed");
  git(base, "clone", "-q", origin, seed);
  writeFileSync(join(seed, ".gitignore"), "dist/\nnode_modules/\n");
  git(seed, "add", ".gitignore");
  git(seed, "commit", "-q", "-m", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  const root = join(base, "repo");
  git(base, "clone", "-q", origin, root);

  const tips: Record<string, string> = {};
  const branch = (branchName: string, file: string) => {
    git(root, "switch", "-q", "-c", branchName, "main");
    tips[branchName] = commit(root, file);
    git(root, "switch", "-q", "main");
  };
  // Fast-forward merged into origin/main.
  branch("task/merged", "merged.txt");
  branch("task/dirty", "dirty.txt");
  branch("task/locked", "locked.txt");
  branch("release/1.0", "release.txt");
  branch("task/parent", "parent.txt");
  git(root, "switch", "-q", "main");
  for (const merged of ["task/merged", "task/dirty", "task/locked", "release/1.0", "task/parent"]) {
    git(root, "merge", "-q", "--no-ff", "-m", `merge ${merged}`, merged);
  }
  // Squash-merged: origin gets the same change under a different commit.
  branch("task/squash", "squash.txt");
  git(root, "switch", "-q", "-c", "task/squash-extra", "main");
  const squashedHead = commit(root, "extra-a.txt");
  tips["task/squash-extra"] = commit(root, "extra-b.txt");
  git(root, "switch", "-q", "main");
  writeFileSync(join(root, "squash.txt"), "squash.txt-squashed");
  writeFileSync(join(root, "extra-a.txt"), "extra-a-squashed");
  git(root, "add", "squash.txt", "extra-a.txt");
  git(root, "commit", "-q", "-m", "squash merges");
  git(root, "push", "-q", "origin", "main");
  // Unmerged, and branches with open pull requests.
  branch("task/unmerged", "unmerged.txt");
  branch("task/open", "open.txt");
  git(root, "fetch", "-q", "origin");

  const worktrees: Record<string, string> = {};
  for (const branchName of ["task/merged", "task/dirty", "task/locked"]) {
    const path = join(base, `wt-${branchName.replace("/", "-")}`);
    git(root, "worktree", "add", "-q", path, branchName);
    worktrees[branchName] = realpathSync(path);
  }
  writeFileSync(join(worktrees["task/dirty"]!, "notes.txt"), "user data");
  git(root, "worktree", "lock", worktrees["task/locked"]!);
  // An ignored symlink into a directory outside the repository; removal must not follow it.
  const external = join(base, "external");
  mkdirSync(external);
  writeFileSync(join(external, "keep.txt"), "external");
  mkdirSync(join(worktrees["task/merged"]!, "node_modules"));
  symlinkSync(external, join(worktrees["task/merged"]!, "node_modules", "link"));
  // Ignored build output and dependency cache in the main worktree.
  mkdirSync(join(root, "dist"));
  writeFileSync(join(root, "dist", "bundle.js"), "x".repeat(8192));
  mkdirSync(join(root, "node_modules", "pkg"), { recursive: true });
  writeFileSync(join(root, "node_modules", "pkg", "index.js"), "y".repeat(8192));

  return {
    root: realpathSync(root),
    origin,
    worktrees,
    tips,
    external,
    open: [
      pr(1, "task/open", tips["task/open"]!),
      pr(2, "task/child", "0".repeat(40), "task/parent"),
    ],
    merged: {
      "task/squash": [pr(3, "task/squash", tips["task/squash"]!)],
      "task/squash-extra": [pr(4, "task/squash-extra", squashedHead)],
    },
  };
}

function ghMock(fx: Fixture, available = true) {
  const calls: string[][] = [];
  const run = (command: string, args: string[] = []): CommandResult => {
    calls.push([command, ...args]);
    const ok = (value: unknown): CommandResult => ({
      command: [command, ...args],
      status: 0,
      stdout: JSON.stringify(value),
      stderr: "",
    });
    if (!available) {
      return { command: [command, ...args], status: 1, stdout: "", stderr: "HTTP 503" };
    }
    const state = args[args.indexOf("--state") + 1];
    if (state === "open") {
      return ok(fx.open);
    }
    const head = args[args.indexOf("--head") + 1]!;
    return ok(fx.merged[head] ?? []);
  };
  return { run, calls };
}

function snapshot(root: string): string {
  return [
    git(root, "for-each-ref", "--format=%(refname) %(objectname)"),
    git(root, "worktree", "list", "--porcelain"),
    git(root, "status", "--porcelain", "--ignored", "--untracked-files=all"),
    readFileSync(join(root, ".git", "index")).toString("base64"),
  ].join("\n---\n");
}

function byName(report: RepositoryHygieneReport, name: string) {
  return report.branches.find((branch) => branch.name === name)!;
}

function worktree(report: RepositoryHygieneReport, path: string) {
  return report.worktrees.find((entry) => entry.path === path)!;
}

beforeAll(() => {
  for (const [key, value] of Object.entries(environment)) {
    saved[key] = process.env[key];
    process.env[key] = value;
  }
  scratch = mkdtempSync(join(tmpdir(), "repository-hygiene-"));
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  rmSync(scratch, { recursive: true, force: true });
});

describe("repository hygiene plan", () => {
  test("classifies worktrees and branches without changing repository state", () => {
    const fx = fixture("plan");
    const gh = ghMock(fx);
    const before = snapshot(fx.root);
    const report = planRepositoryHygiene(fx.root, { repository: REPO, gh: gh.run });
    expect(snapshot(fx.root)).toBe(before);
    expect(gh.calls.every((call) => call[1] === "pr" && call[2] === "list")).toBe(true);

    expect(report.target).toBe("origin/main");
    expect(report.pullRequestEvidence).toBe("available");
    expect(byName(report, "main")).toMatchObject({ state: "preserved" });
    expect(byName(report, "main").reasons).toContain("protected");
    expect(byName(report, "task/merged")).toMatchObject({
      state: "candidate",
      evidence: "ancestor",
    });
    expect(byName(report, "task/squash")).toMatchObject({
      state: "candidate",
      evidence: "merged-pr#3",
    });
    expect(byName(report, "task/squash-extra")).toMatchObject({
      state: "ambiguous",
      reasons: ["post-merge-changes"],
    });
    expect(byName(report, "task/unmerged")).toMatchObject({
      state: "preserved",
      reasons: ["unmerged"],
    });
    expect(byName(report, "task/open").reasons).toContain("open-pr#1");
    expect(byName(report, "task/parent")).toMatchObject({
      state: "preserved",
      reasons: ["dependent-pr"],
    });
    expect(byName(report, "release/1.0")).toMatchObject({
      state: "preserved",
      reasons: ["protected"],
    });
    expect(byName(report, "task/dirty")).toMatchObject({
      state: "preserved",
      reasons: ["checked-out"],
    });
    expect(byName(report, "task/locked")).toMatchObject({
      state: "preserved",
      reasons: ["checked-out"],
    });

    expect(worktree(report, fx.worktrees["task/merged"]!).state).toBe("candidate");
    expect(worktree(report, fx.worktrees["task/dirty"]!)).toMatchObject({
      state: "preserved",
      reasons: ["dirty"],
    });
    expect(worktree(report, fx.worktrees["task/locked"]!)).toMatchObject({
      state: "preserved",
      reasons: ["locked"],
    });
    expect(worktree(report, fx.root).reasons).toEqual(["main-worktree"]);

    expect(report.space.worktrees.reclaimableBytes).toBe(
      worktree(report, fx.worktrees["task/merged"]!).bytes,
    );
    expect(report.space.worktrees.bytes).toBeGreaterThan(report.space.worktrees.reclaimableBytes);
    expect(report.space.buildOutputs.paths.map((path) => path.path)).toEqual(["dist"]);
    expect(report.space.buildOutputs.bytes).toBeGreaterThanOrEqual(8192);
    expect(report.space.buildOutputs.reclaimableBytes).toBe(0);
    expect(report.space.dependencyCaches.paths.map((path) => path.path)).toEqual(["node_modules"]);
    expect(report.space.gitObjects.bytes).toBeGreaterThan(0);
    expect(report.remoteTracking).toEqual({ remote: "origin", stale: [] });
  });

  test("missing pull-request evidence reports branches instead of deleting them", () => {
    const fx = fixture("no-evidence");
    const report = planRepositoryHygiene(fx.root, {
      repository: REPO,
      gh: ghMock(fx, false).run,
    });
    expect(report.pullRequestEvidence).toBe("unavailable");
    expect(report.branches.filter((branch) => branch.state === "candidate")).toEqual([]);
    // Merged locally, but an open or stacked pull request cannot be ruled out.
    expect(byName(report, "task/parent")).toMatchObject({
      state: "ambiguous",
      evidence: null,
      reasons: ["pr-evidence-unavailable"],
    });
    expect(byName(report, "task/squash").state).toBe("ambiguous");
    expect(worktree(report, fx.worktrees["task/merged"]!).state).toBe("ambiguous");

    const result = repositoryHygiene(fx.root, { repository: REPO, gh: ghMock(fx, false).run });
    expect(result.status).toBe("passed");
    expect(result.diagnostics.map((diagnostic) => diagnostic.code)).toContain(
      "repository-hygiene-pr-evidence-unavailable",
    );
  });

  test("reports remote-tracking references whose remote branch is gone", () => {
    const fx = fixture("remote-prune");
    git(fx.root, "push", "-q", "origin", "task/unmerged");
    git(fx.origin, "branch", "-D", "task/unmerged");
    const report = planRepositoryHygiene(fx.root, { repository: REPO, gh: ghMock(fx).run });
    expect(report.remoteTracking.stale).toEqual(["origin/task/unmerged"]);
  });
});

describe("repository hygiene apply", () => {
  test("removes only verified candidates and preserves everything else", () => {
    const fx = fixture("apply");
    git(fx.root, "push", "-q", "origin", "task/unmerged");
    git(fx.origin, "branch", "-D", "task/unmerged");
    const options = { repository: REPO, gh: ghMock(fx).run };
    const plan = planRepositoryHygiene(fx.root, options);
    const { applied, report } = applyRepositoryHygiene(plan, options);

    expect(applied.removedWorktrees).toEqual([fx.worktrees["task/merged"]!]);
    expect(applied.deletedBranches.toSorted()).toEqual(["task/merged", "task/squash"]);
    expect(applied.prunedRemoteRefs).toEqual(["origin/task/unmerged"]);
    expect(applied.skipped).toEqual([]);
    expect(applied.maintenance).toBe(true);

    expect(existsSync(fx.worktrees["task/merged"]!)).toBe(false);
    expect(readFileSync(join(fx.external, "keep.txt"), "utf8")).toBe("external");
    expect(readFileSync(join(fx.worktrees["task/dirty"]!, "notes.txt"), "utf8")).toBe("user data");
    expect(existsSync(fx.worktrees["task/locked"]!)).toBe(true);
    expect(existsSync(join(fx.root, "dist", "bundle.js"))).toBe(true);
    expect(existsSync(join(fx.root, "node_modules", "pkg", "index.js"))).toBe(true);
    const remaining = git(fx.root, "for-each-ref", "--format=%(refname:short)", "refs/heads")
      .split("\n")
      .toSorted();
    expect(remaining).toEqual([
      "main",
      "release/1.0",
      "task/dirty",
      "task/locked",
      "task/open",
      "task/parent",
      "task/squash-extra",
      "task/unmerged",
    ]);
    expect(git(fx.root, "rev-parse", "task/unmerged")).toBe(fx.tips["task/unmerged"]!);
    expect(report.branches.filter((branch) => branch.state === "candidate")).toEqual([]);
  });

  test("skips candidates that changed after the plan (stale-plan race)", () => {
    const fx = fixture("stale");
    const options = { repository: REPO, gh: ghMock(fx).run };
    const plan = planRepositoryHygiene(fx.root, options);
    expect(byName(plan, "task/squash").state).toBe("candidate");

    // Another worker adds a commit to the squash-merged branch and edits the merged worktree.
    git(fx.root, "switch", "-q", "task/squash");
    const moved = commit(fx.root, "late.txt");
    git(fx.root, "switch", "-q", "main");
    writeFileSync(join(fx.worktrees["task/merged"]!, "merged.txt"), "late edit");

    const { applied } = applyRepositoryHygiene(plan, options);
    expect(applied.removedWorktrees).toEqual([]);
    expect(applied.deletedBranches).toEqual([]);
    expect(applied.skipped).toEqual([
      { kind: "worktree", name: fx.worktrees["task/merged"]!, reason: "stale-plan" },
      { kind: "branch", name: "task/merged", reason: "checked-out" },
      { kind: "branch", name: "task/squash", reason: "stale-plan" },
    ]);
    expect(git(fx.root, "rev-parse", "task/squash")).toBe(moved);
    expect(existsSync(fx.worktrees["task/merged"]!)).toBe(true);
  });
});

describe("fleet hygiene", () => {
  test("reports every child repository read-only", () => {
    const fx = fixture("fleet/a");
    const before = snapshot(fx.root);
    const result = fleetRepositoryHygiene(join(scratch, "fleet/a"), { gh: ghMock(fx).run });
    expect(snapshot(fx.root)).toBe(before);
    expect(result.status).toBe("passed");
    const data = result.data as {
      repositories: RepositoryHygieneReport[];
      totals: { candidateBranches: number };
    };
    // The seed clone and the clone; linked worktrees are reported by their main checkout only.
    // Local origin paths give no GitHub id, so no branch is a candidate.
    expect(data.repositories.map((report) => report.root).toSorted()).toEqual(
      [fx.root, realpathSync(join(scratch, "fleet/a/seed"))].toSorted(),
    );
    expect(data.totals.candidateBranches).toBe(0);
  });
});
