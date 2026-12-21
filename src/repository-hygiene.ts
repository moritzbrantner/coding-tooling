// Conservative local repository hygiene (moritzbrantner/coding-tooling#421; conventions REPO-023, GIT-008).
//
// `planRepositoryHygiene` is read-only: it classifies linked worktrees and local branches and
// estimates reclaimable space without mutating refs, worktrees, the index or files.
// `applyRepositoryHygiene` removes only candidates of a given plan, after fetching with prune and
// revalidating each candidate immediately before its mutation. Anything without verified
// integration evidence is reported, never deleted. Build outputs and dependency caches are
// reported only; nothing here deletes caches, rewrites branches or expires reflogs.
import { lstatSync, readdirSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve } from "node:path";

import { repositoryDirectories } from "./fleet-authority-graph.ts";
import { repositoryFromOrigin } from "./fleet-renovate.ts";
import type { Diagnostic, ResultEnvelope, ResultStatus } from "./model.ts";
import { type CommandResult, runCommand } from "./shared.ts";

export const REPOSITORY_HYGIENE_VERSION = "coding-tooling/repository-hygiene/v1" as const;
export const FLEET_REPOSITORY_HYGIENE_VERSION =
  "coding-tooling/fleet-repository-hygiene/v1" as const;

/** The only remote whose default branch is used as integration target and that is pruned. */
const REMOTE = "origin";
/** Persistent release, distribution and deployment branches; never deletion candidates. */
const PROTECTED_BRANCH =
  /^(main|master|trunk|develop|development|stable|production|staging|gh-pages|pages)$|^(release|releases|dist|distribution|deploy|deployment|hotfix|maintenance|support)([/-].*)?$/;
const BUILD_OUTPUT_NAMES = new Set([
  ".artifacts",
  ".next",
  ".nuxt",
  ".output",
  ".parcel-cache",
  ".svelte-kit",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "obj",
  "out",
  "storybook-static",
  "target",
]);
const DEPENDENCY_CACHE_NAMES = new Set([
  ".gradle",
  ".pnpm-store",
  ".venv",
  ".yarn-cache",
  "node_modules",
  "venv",
]);

type Runner = (command: string, args?: string[], cwd?: string, inherit?: boolean) => CommandResult;

export type PullRequestRecord = {
  number: number;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  isCrossRepository?: boolean;
};

export type RepositoryHygieneOptions = {
  /** GitHub `owner/name`; defaults to the owner/name of the `origin` URL. */
  repository?: string;
  /** Runner for `gh` calls only; Git always runs locally. Tests inject an offline mock. */
  gh?: Runner;
};

export type HygieneState = "candidate" | "preserved" | "ambiguous";

export type WorktreeEntry = {
  path: string;
  head: string | null;
  branch: string | null;
  state: HygieneState;
  reasons: string[];
  bytes: number;
};

export type BranchEntry = {
  name: string;
  tip: string;
  state: HygieneState;
  /** Verified integration evidence, for example `ancestor`, `patch-equivalent` or `merged-pr#12`. */
  evidence: string | null;
  reasons: string[];
};

export type SpaceCategory = { bytes: number; reclaimableBytes: number; sharedBytes: number };
export type OutputPath = { path: string; bytes: number; sharedBytes: number };

export type RepositoryHygieneReport = {
  schemaVersion: typeof REPOSITORY_HYGIENE_VERSION;
  root: string;
  repository: string | null;
  target: string | null;
  pullRequestEvidence: "available" | "unavailable";
  worktrees: WorktreeEntry[];
  branches: BranchEntry[];
  remoteTracking: { remote: string | null; stale: string[] | null };
  space: {
    worktrees: SpaceCategory;
    gitObjects: SpaceCategory & { looseBytes: number };
    buildOutputs: SpaceCategory & { paths: OutputPath[] };
    dependencyCaches: SpaceCategory & { paths: OutputPath[] };
  };
};

export type HygieneApplied = {
  fetched: boolean;
  prunedRemoteRefs: string[];
  removedWorktrees: string[];
  deletedBranches: string[];
  skipped: Array<{ kind: "worktree" | "branch"; name: string; reason: string }>;
  maintenance: boolean;
};

class GitFailure extends Error {}

function git(root: string, args: string[]): CommandResult {
  // `--no-optional-locks` keeps status from refreshing the index: planning writes nothing.
  return runCommand("git", ["--no-optional-locks", ...args], root);
}

function gitOk(root: string, args: string[]): string {
  const result = git(root, args);
  if (result.status !== 0) {
    throw new GitFailure(
      `git ${args.join(" ")} failed: ${(result.stderr || result.error || "").trim()}`,
    );
  }
  return result.stdout;
}

function succeeds(root: string, args: string[]): boolean {
  return git(root, args).status === 0;
}

type RawWorktree = {
  path: string;
  head: string | null;
  branch: string | null;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
};

function listWorktrees(root: string): RawWorktree[] {
  const entries: RawWorktree[] = [];
  let current: RawWorktree | undefined;
  for (const line of gitOk(root, ["worktree", "list", "--porcelain"]).split("\n")) {
    if (line.startsWith("worktree ")) {
      current = {
        path: line.slice("worktree ".length),
        head: null,
        branch: null,
        bare: false,
        locked: false,
        prunable: false,
      };
      entries.push(current);
    } else if (!current) {
      continue;
    } else if (line.startsWith("HEAD ")) {
      current.head = line.slice(5);
    } else if (line.startsWith("branch refs/heads/")) {
      current.branch = line.slice("branch refs/heads/".length);
    } else if (line === "bare") {
      current.bare = true;
    } else if (line === "locked" || line.startsWith("locked ")) {
      current.locked = true;
    } else if (line === "prunable" || line.startsWith("prunable ")) {
      current.prunable = true;
    }
  }
  return entries;
}

function integrationTarget(root: string): string | null {
  const symbolic = git(root, ["symbolic-ref", "--quiet", `refs/remotes/${REMOTE}/HEAD`]);
  if (symbolic.status === 0 && symbolic.stdout.trim()) {
    return symbolic.stdout.trim().replace(/^refs\/remotes\//, "");
  }
  for (const name of ["main", "master"]) {
    if (succeeds(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${REMOTE}/${name}`])) {
      return `${REMOTE}/${name}`;
    }
  }
  return null;
}

type PullRequestEvidence = {
  open: PullRequestRecord[];
  merged: (branch: string) => PullRequestRecord[] | undefined;
};

function parsePullRequests(result: CommandResult): PullRequestRecord[] | undefined {
  if (result.status !== 0) {
    return undefined;
  }
  try {
    const parsed = JSON.parse(result.stdout) as PullRequestRecord[];
    return Array.isArray(parsed) ? parsed.filter((record) => !record.isCrossRepository) : undefined;
  } catch {
    return undefined;
  }
}

function pullRequestEvidence(
  repository: string | null,
  gh: Runner,
  cwd: string,
): PullRequestEvidence | undefined {
  if (!repository) {
    return undefined;
  }
  const fields = "number,headRefName,headRefOid,baseRefName,isCrossRepository";
  const open = parsePullRequests(
    gh(
      "gh",
      ["pr", "list", "--repo", repository, "--state", "open", "--limit", "1000", "--json", fields],
      cwd,
    ),
  );
  if (!open) {
    return undefined;
  }
  const cache = new Map<string, PullRequestRecord[] | undefined>();
  return {
    open,
    merged(branch) {
      if (!cache.has(branch)) {
        cache.set(
          branch,
          parsePullRequests(
            gh(
              "gh",
              [
                "pr",
                "list",
                "--repo",
                repository,
                "--state",
                "merged",
                "--head",
                branch,
                "--limit",
                "50",
                "--json",
                fields,
              ],
              cwd,
            ),
          ),
        );
      }
      return cache.get(branch);
    },
  };
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  return succeeds(root, ["merge-base", "--is-ancestor", ancestor, descendant]);
}

/** Every commit of `tip` not in `target` has a patch-equivalent commit there (rebase merges). */
function patchEquivalent(root: string, target: string, tip: string): boolean {
  const result = git(root, ["cherry", target, tip]);
  if (result.status !== 0) {
    return false;
  }
  const lines = result.stdout.split("\n").filter(Boolean);
  return lines.length > 0 && lines.every((line) => line.startsWith("- "));
}

type Integration = { evidence: string | null; ambiguous: string | null };

function integrationOf(
  root: string,
  target: string,
  defaultBranch: string,
  name: string | null,
  tip: string,
  prs: PullRequestEvidence | undefined,
): Integration {
  if (isAncestor(root, tip, target)) {
    return { evidence: "ancestor", ambiguous: null };
  }
  if (patchEquivalent(root, target, tip)) {
    return { evidence: "patch-equivalent", ambiguous: null };
  }
  if (!name) {
    return { evidence: null, ambiguous: null };
  }
  if (!prs) {
    return { evidence: null, ambiguous: "integration-unverified" };
  }
  const merged = prs.merged(name);
  if (!merged) {
    return { evidence: null, ambiguous: "pr-evidence-unavailable" };
  }
  let ambiguous: string | null = null;
  for (const pr of merged.toSorted((left, right) => right.number - left.number)) {
    if (pr.baseRefName !== defaultBranch) {
      ambiguous = `merged-into-${pr.baseRefName}`;
      continue;
    }
    // Squash or rebase merge: the merged head must contain the local tip exactly; a local tip
    // with commits on top of the merged head has post-merge changes and is only reported.
    if (pr.headRefOid === tip || isAncestor(root, tip, pr.headRefOid)) {
      return { evidence: `merged-pr#${pr.number}`, ambiguous: null };
    }
    ambiguous = "post-merge-changes";
  }
  return { evidence: null, ambiguous };
}

function decide(hardReasons: string[], integration: Integration): HygieneState {
  if (hardReasons.length > 0) {
    return "preserved";
  }
  if (integration.evidence) {
    return "candidate";
  }
  return integration.ambiguous ? "ambiguous" : "preserved";
}

function withIntegrationReasons(reasons: string[], integration: Integration): string[] {
  const all = [...reasons];
  if (!integration.evidence) {
    all.push(integration.ambiguous ?? "unmerged");
  }
  return all;
}

/** Disk usage under `path` without following symlinks; hard-linked files count once as shared. */
function measure(path: string, seen: Set<string>): { bytes: number; sharedBytes: number } {
  let bytes = 0;
  let sharedBytes = 0;
  const stack = [path];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      continue;
    }
    const key = `${stat.dev}:${stat.ino}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    const size = typeof stat.blocks === "number" ? stat.blocks * 512 : stat.size;
    if (stat.isDirectory()) {
      bytes += size;
      try {
        for (const entry of readdirSync(current)) {
          stack.push(join(current, entry));
        }
      } catch {
        // Unreadable directories are skipped; the estimate is a lower bound.
      }
    } else if (stat.isFile() && stat.nlink > 1) {
      sharedBytes += size;
    } else {
      bytes += size;
    }
  }
  return { bytes, sharedBytes };
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

function staleRemoteRefs(root: string, remote: string | null): string[] | null {
  if (!remote) {
    return null;
  }
  const result = git(root, ["remote", "prune", "--dry-run", remote]);
  if (result.status !== 0) {
    return null;
  }
  return result.stdout
    .split("\n")
    .map((line) => /\[would prune\]\s+(\S+)/.exec(line)?.[1])
    .filter((name): name is string => Boolean(name))
    .toSorted();
}

function gitObjectSpace(root: string, seen: Set<string>): SpaceCategory & { looseBytes: number } {
  const commonDir = resolve(root, gitOk(root, ["rev-parse", "--git-common-dir"]).trim());
  const { bytes, sharedBytes } = measure(join(commonDir, "objects"), seen);
  const counts = Object.fromEntries(
    gitOk(root, ["count-objects", "-v"])
      .split("\n")
      .map((line) => line.split(":").map((part) => part.trim()))
      .filter((parts) => parts.length === 2)
      .map(([key, value]) => [key, Number(value)]),
  ) as Record<string, number>;
  return {
    bytes,
    sharedBytes,
    looseBytes: (counts.size ?? 0) * 1024,
    // Only garbage is reclaimable without pruning unreachable objects or expiring reflogs.
    reclaimableBytes: (counts["size-garbage"] ?? 0) * 1024,
  };
}

function ignoredOutputs(
  root: string,
  linkedWorktrees: string[],
  seen: Set<string>,
): { buildOutputs: OutputPath[]; dependencyCaches: OutputPath[] } {
  const buildOutputs: OutputPath[] = [];
  const dependencyCaches: OutputPath[] = [];
  const listed = gitOk(root, [
    "ls-files",
    "--others",
    "--ignored",
    "--exclude-standard",
    "--directory",
    "-z",
  ]);
  for (const entry of listed.split("\0").filter((value) => value.endsWith("/"))) {
    const absolute = resolve(root, entry);
    const name = basename(absolute);
    let bucket: OutputPath[] | undefined;
    if (BUILD_OUTPUT_NAMES.has(name)) {
      bucket = buildOutputs;
    } else if (DEPENDENCY_CACHE_NAMES.has(name)) {
      bucket = dependencyCaches;
    }
    if (
      !bucket ||
      linkedWorktrees.some((path) => within(absolute, path) || within(path, absolute))
    ) {
      continue;
    }
    bucket.push({ path: entry.replace(/\/$/, ""), ...measure(absolute, seen) });
  }
  return {
    buildOutputs: buildOutputs.toSorted((left, right) => left.path.localeCompare(right.path)),
    dependencyCaches: dependencyCaches.toSorted((left, right) =>
      left.path.localeCompare(right.path),
    ),
  };
}

function outputCategory(paths: OutputPath[]): SpaceCategory & { paths: OutputPath[] } {
  return {
    bytes: paths.reduce((total, path) => total + path.bytes, 0),
    sharedBytes: paths.reduce((total, path) => total + path.sharedBytes, 0),
    // Reported only: deleting caches or build outputs is left to the repository's own tooling.
    reclaimableBytes: 0,
    paths,
  };
}

function hasRemote(root: string): boolean {
  return git(root, ["remote"]).stdout.split("\n").includes(REMOTE);
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function isDirty(path: string): boolean {
  const status = git(path, ["status", "--porcelain", "--untracked-files=all"]);
  return status.status !== 0 || status.stdout.trim() !== "";
}

/** Read-only classification of one repository; never mutates refs, worktrees or files. */
export function planRepositoryHygiene(
  repositoryRoot: string,
  options: RepositoryHygieneOptions = {},
): RepositoryHygieneReport {
  const root = resolve(gitOk(resolve(repositoryRoot), ["rev-parse", "--show-toplevel"]).trim());
  const remote = hasRemote(root) ? REMOTE : null;
  const origin = remote ? git(root, ["config", "--get", `remote.${REMOTE}.url`]) : undefined;
  const repository =
    options.repository ??
    (origin?.status === 0 ? (repositoryFromOrigin(origin.stdout) ?? null) : null);
  const target = remote ? integrationTarget(root) : null;
  const defaultBranch = target ? target.slice(`${REMOTE}/`.length) : null;
  const prs = pullRequestEvidence(repository, options.gh ?? runCommand, root);
  const openHeads = new Map((prs?.open ?? []).map((pr) => [pr.headRefName, pr.number]));
  const openBases = new Set((prs?.open ?? []).map((pr) => pr.baseRefName));

  const rawWorktrees = listWorktrees(root);
  const mainPath = rawWorktrees[0]?.path;

  // Local branches and their local upstreams, to detect locally stacked branches.
  const refs = gitOk(root, [
    "for-each-ref",
    "--format=%(refname:short)%00%(objectname)%00%(upstream)",
    "refs/heads",
  ])
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [name = "", tip = "", upstream = ""] = line.split("\0");
      return { name, tip, upstream };
    });
  const localDependents = new Set(
    refs
      .filter((ref) => ref.upstream.startsWith("refs/heads/"))
      .map((ref) => ref.upstream.slice("refs/heads/".length)),
  );

  const branchIntegration = new Map<string, { hard: string[]; integration: Integration }>();
  for (const ref of refs) {
    const hard: string[] = [];
    if (ref.name === defaultBranch || PROTECTED_BRANCH.test(ref.name)) {
      hard.push("protected");
    }
    if (openHeads.has(ref.name)) {
      hard.push(`open-pr#${openHeads.get(ref.name)}`);
    }
    if (openBases.has(ref.name)) {
      hard.push("dependent-pr");
    }
    if (localDependents.has(ref.name)) {
      hard.push("dependent-branch");
    }
    let integration: Integration;
    if (!target || !defaultBranch) {
      integration = { evidence: null, ambiguous: "no-integration-target" };
    } else if (!prs) {
      // Without pull-request evidence an open or stacked PR cannot be ruled out.
      const local = integrationOf(root, target, defaultBranch, ref.name, ref.tip, undefined);
      integration = local.evidence
        ? { evidence: null, ambiguous: "pr-evidence-unavailable" }
        : local;
    } else {
      integration = integrationOf(root, target, defaultBranch, ref.name, ref.tip, prs);
    }
    branchIntegration.set(ref.name, { hard, integration });
  }

  const worktrees: WorktreeEntry[] = rawWorktrees.map((raw) => {
    const reasons: string[] = [];
    let integration: Integration = { evidence: null, ambiguous: null };
    if (raw.path === mainPath) {
      reasons.push("main-worktree");
    } else if (raw.bare) {
      reasons.push("bare");
    } else if (raw.prunable) {
      reasons.push("missing-directory");
    } else {
      if (raw.locked) {
        reasons.push("locked");
      }
      if (isSymlink(raw.path)) {
        reasons.push("symlink");
      } else if (isDirty(raw.path)) {
        reasons.push("dirty");
      }
      if (raw.branch) {
        const branch = branchIntegration.get(raw.branch);
        reasons.push(...(branch?.hard ?? []));
        integration = branch?.integration ?? integration;
      } else if (raw.head && target) {
        // Detached: no branch and so no pull request; only local integration evidence counts.
        integration = integrationOf(root, target, defaultBranch!, null, raw.head, prs);
      } else {
        integration = { evidence: null, ambiguous: "no-integration-target" };
      }
    }
    let state: HygieneState;
    if (raw.path === mainPath || raw.bare) {
      state = "preserved";
    } else if (raw.prunable) {
      state = "ambiguous";
    } else {
      state = decide(reasons, integration);
    }
    return {
      path: raw.path,
      head: raw.head,
      branch: raw.branch,
      state,
      reasons:
        state === "candidate" || raw.path === mainPath || raw.bare || raw.prunable
          ? reasons
          : withIntegrationReasons(reasons, integration),
      bytes: 0,
    };
  });
  const candidateWorktrees = new Set(
    worktrees.filter((worktree) => worktree.state === "candidate").map((worktree) => worktree.path),
  );
  const checkedOut = new Set(
    worktrees
      .filter((worktree) => worktree.branch && !candidateWorktrees.has(worktree.path))
      .map((worktree) => worktree.branch!),
  );

  const branches: BranchEntry[] = refs.map((ref) => {
    const { hard, integration } = branchIntegration.get(ref.name)!;
    const reasons = checkedOut.has(ref.name) ? [...hard, "checked-out"] : [...hard];
    const state = decide(reasons, integration);
    return {
      name: ref.name,
      tip: ref.tip,
      state,
      evidence: integration.evidence,
      reasons: state === "candidate" ? reasons : withIntegrationReasons(reasons, integration),
    };
  });

  const seen = new Set<string>();
  const gitObjects = gitObjectSpace(root, seen);
  const linkedPaths = worktrees
    .filter((worktree) => worktree.path !== mainPath)
    .map((worktree) => worktree.path);
  for (const worktree of worktrees) {
    if (worktree.path !== mainPath && !isSymlink(worktree.path)) {
      worktree.bytes = measure(worktree.path, seen).bytes;
    }
  }
  const outputs = ignoredOutputs(root, linkedPaths, seen);
  const linked = worktrees.filter((worktree) => worktree.path !== mainPath);

  return {
    schemaVersion: REPOSITORY_HYGIENE_VERSION,
    root,
    repository,
    target,
    pullRequestEvidence: prs ? "available" : "unavailable",
    worktrees,
    branches: branches.toSorted((left, right) => left.name.localeCompare(right.name)),
    remoteTracking: { remote, stale: staleRemoteRefs(root, remote) },
    space: {
      worktrees: {
        bytes: linked.reduce((total, worktree) => total + worktree.bytes, 0),
        sharedBytes: 0,
        reclaimableBytes: linked
          .filter((worktree) => worktree.state === "candidate")
          .reduce((total, worktree) => total + worktree.bytes, 0),
      },
      gitObjects,
      buildOutputs: outputCategory(outputs.buildOutputs),
      dependencyCaches: outputCategory(outputs.dependencyCaches),
    },
  };
}

function currentWorktree(root: string, path: string): RawWorktree | undefined {
  return listWorktrees(root).find((worktree) => worktree.path === path);
}

/**
 * Removes the candidates of `plan` that are still candidates with the same head after a fresh
 * fetch with prune, revalidating each immediately before its mutation. Everything else is kept.
 */
export function applyRepositoryHygiene(
  plan: RepositoryHygieneReport,
  options: RepositoryHygieneOptions = {},
): { report: RepositoryHygieneReport; applied: HygieneApplied; diagnostics: Diagnostic[] } {
  const root = plan.root;
  const diagnostics: Diagnostic[] = [];
  const applied: HygieneApplied = {
    fetched: false,
    prunedRemoteRefs: [],
    removedWorktrees: [],
    deletedBranches: [],
    skipped: [],
    maintenance: false,
  };
  if (plan.remoteTracking.remote) {
    const before = new Set(
      gitOk(root, ["for-each-ref", "--format=%(refname:short)", `refs/remotes/${REMOTE}`])
        .split("\n")
        .filter(Boolean),
    );
    const fetch = git(root, ["fetch", "--prune", REMOTE]);
    applied.fetched = fetch.status === 0;
    if (fetch.status !== 0) {
      diagnostics.push({
        code: "repository-hygiene-fetch-failed",
        message: `git fetch --prune ${REMOTE} failed; integration is checked against the existing remote-tracking refs: ${fetch.stderr.trim()}`,
      });
    }
    const after = new Set(
      gitOk(root, ["for-each-ref", "--format=%(refname:short)", `refs/remotes/${REMOTE}`])
        .split("\n")
        .filter(Boolean),
    );
    applied.prunedRemoteRefs = [...before].filter((ref) => !after.has(ref)).toSorted();
  }

  const fresh = planRepositoryHygiene(root, options);
  const freshWorktrees = new Map(fresh.worktrees.map((worktree) => [worktree.path, worktree]));
  for (const planned of plan.worktrees.filter((worktree) => worktree.state === "candidate")) {
    const skip = (reason: string) =>
      applied.skipped.push({ kind: "worktree", name: planned.path, reason });
    const now = freshWorktrees.get(planned.path);
    if (!now || now.state !== "candidate" || now.head !== planned.head) {
      skip("stale-plan");
      continue;
    }
    // Revalidate immediately before the mutation.
    const raw = currentWorktree(root, planned.path);
    if (
      !raw ||
      raw.locked ||
      raw.head !== planned.head ||
      raw.branch !== planned.branch ||
      isSymlink(planned.path) ||
      isDirty(planned.path)
    ) {
      skip("stale-plan");
      continue;
    }
    // Never `--force`: Git itself refuses to remove modified or untracked content.
    const removed = git(root, ["worktree", "remove", planned.path]);
    if (removed.status === 0) {
      applied.removedWorktrees.push(planned.path);
    } else {
      skip(`git-refused: ${removed.stderr.trim()}`);
    }
  }

  const freshBranches = new Map(fresh.branches.map((branch) => [branch.name, branch]));
  for (const planned of plan.branches.filter((branch) => branch.state === "candidate")) {
    const skip = (reason: string) =>
      applied.skipped.push({ kind: "branch", name: planned.name, reason });
    const now = freshBranches.get(planned.name);
    const holder = listWorktrees(root).find((worktree) => worktree.branch === planned.name);
    if (!now || now.tip !== planned.tip) {
      skip("stale-plan");
      continue;
    }
    // A skipped worktree removal leaves its branch checked out.
    if (holder) {
      skip("checked-out");
      continue;
    }
    if (now.state !== "candidate") {
      skip("stale-plan");
      continue;
    }
    // Compare-and-delete: fails if the branch moved after revalidation.
    const deleted = git(root, ["update-ref", "-d", `refs/heads/${planned.name}`, planned.tip]);
    if (deleted.status === 0) {
      applied.deletedBranches.push(planned.name);
      git(root, ["config", "--remove-section", `branch.${planned.name}`]);
    } else {
      skip(`git-refused: ${deleted.stderr.trim()}`);
    }
  }

  // Ordinary maintenance only: no gc, so no reflog expiration or unreachable-object pruning.
  const maintenance = git(root, ["maintenance", "run", "--task=loose-objects", "--task=pack-refs"]);
  applied.maintenance = maintenance.status === 0;
  if (maintenance.status !== 0) {
    diagnostics.push({
      code: "repository-hygiene-maintenance-failed",
      message: maintenance.stderr.trim() || "git maintenance run failed",
    });
  }

  return { report: planRepositoryHygiene(root, options), applied, diagnostics };
}

function envelope(
  operation: "repository-hygiene" | "fleet-repository-hygiene",
  status: ResultStatus,
  started: number,
  data: Record<string, unknown>,
  diagnostics: Diagnostic[],
): ResultEnvelope<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    operation,
    status,
    durationMs: Date.now() - started,
    data,
    diagnostics,
  };
}

/** `coding-tooling repository hygiene [--apply]` for one repository. */
export function repositoryHygiene(
  repositoryRoot: string,
  options: RepositoryHygieneOptions & { apply?: boolean } = {},
): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  try {
    const plan = planRepositoryHygiene(repositoryRoot, options);
    const diagnostics = pullRequestDiagnostics(plan);
    if (!options.apply) {
      return envelope(
        "repository-hygiene",
        "passed",
        started,
        { mode: "report", ...plan },
        diagnostics,
      );
    }
    const result = applyRepositoryHygiene(plan, options);
    return envelope(
      "repository-hygiene",
      "passed",
      started,
      { mode: "apply", ...result.report, applied: result.applied },
      [...diagnostics, ...result.diagnostics],
    );
  } catch (error) {
    if (!(error instanceof GitFailure)) {
      throw error;
    }
    return envelope(
      "repository-hygiene",
      "unavailable",
      started,
      { mode: options.apply ? "apply" : "report", root: resolve(repositoryRoot) },
      [{ code: "repository-hygiene-git-unavailable", message: error.message }],
    );
  }
}

function pullRequestDiagnostics(plan: RepositoryHygieneReport): Diagnostic[] {
  if (plan.pullRequestEvidence === "available") {
    return [];
  }
  return [
    {
      code: "repository-hygiene-pr-evidence-unavailable",
      message: plan.repository
        ? `Pull requests of ${plan.repository} could not be read; branches are reported, not deleted.`
        : "No GitHub repository identified; branches are reported, not deleted.",
      path: plan.root,
    },
  ];
}

/** `coding-tooling fleet hygiene`: read-only report over the direct child repositories of root. */
export function fleetRepositoryHygiene(
  fleetRoot: string,
  options: Pick<RepositoryHygieneOptions, "gh"> = {},
): ResultEnvelope<Record<string, unknown>> {
  const started = Date.now();
  const root = resolve(fleetRoot);
  const diagnostics: Diagnostic[] = [];
  const repositories: RepositoryHygieneReport[] = [];
  const unavailable: string[] = [];
  for (const checkout of repositoryDirectories(root)) {
    // A `.git` file marks a linked worktree (or submodule); its main checkout reports it.
    if (lstatSync(join(checkout, ".git")).isFile()) {
      continue;
    }
    try {
      repositories.push(planRepositoryHygiene(checkout, options));
    } catch (error) {
      if (!(error instanceof GitFailure)) {
        throw error;
      }
      unavailable.push(checkout);
      diagnostics.push({
        code: "repository-hygiene-git-unavailable",
        message: error.message,
        path: checkout,
      });
    }
  }
  const total = (pick: (report: RepositoryHygieneReport) => SpaceCategory) => ({
    bytes: repositories.reduce((sum, report) => sum + pick(report).bytes, 0),
    reclaimableBytes: repositories.reduce((sum, report) => sum + pick(report).reclaimableBytes, 0),
    sharedBytes: repositories.reduce((sum, report) => sum + pick(report).sharedBytes, 0),
  });
  return envelope(
    "fleet-repository-hygiene",
    unavailable.length > 0 ? "unavailable" : "passed",
    started,
    {
      schemaVersion: FLEET_REPOSITORY_HYGIENE_VERSION,
      root,
      mode: "report",
      totals: {
        worktrees: total((report) => report.space.worktrees),
        gitObjects: total((report) => report.space.gitObjects),
        buildOutputs: total((report) => report.space.buildOutputs),
        dependencyCaches: total((report) => report.space.dependencyCaches),
        candidateWorktrees: repositories.reduce(
          (sum, report) => sum + report.worktrees.filter((w) => w.state === "candidate").length,
          0,
        ),
        candidateBranches: repositories.reduce(
          (sum, report) => sum + report.branches.filter((b) => b.state === "candidate").length,
          0,
        ),
      },
      repositories,
      unavailable,
    },
    diagnostics,
  );
}
