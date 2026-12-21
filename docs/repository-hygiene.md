# Repository hygiene

`repository hygiene` implements conventions REPO-023 and GIT-008 for one local checkout: it reports reclaimable space and removes only verified-disposable task worktrees and branches. `fleet hygiene` runs the same read-only report over every repository directly under `--root`.

```sh
coding-tooling repository hygiene [--root <path>] [--json]            # read-only report (default)
coding-tooling repository hygiene [--root <path>] --apply [--json]    # remove verified candidates
coding-tooling fleet hygiene [--root <path>] [--json]                 # read-only, all child checkouts
```

Scheduling and agent lifecycle stay outside coding-tooling: callers run the same command after integration or periodically.

## Report

Without `--apply` nothing is mutated: no fetch, no index refresh (`git --no-optional-locks`), no ref, worktree or file changes. GitHub is only read (`gh pr list`).

- `target`: the integration target, `origin/HEAD` (falling back to `origin/main`, then `origin/master`). Only the `origin` remote is used.
- `worktrees[]` and `branches[]`: each has a `state` and `reasons`.
  - `candidate`: verified integrated and nothing requires it; `--apply` removes it.
  - `preserved`: kept for a definite reason, such as `main-worktree`, `locked`, `dirty` (modified or untracked files), `symlink`, `protected`, `open-pr#<n>`, `dependent-pr` (an open PR targets the branch), `dependent-branch` (a local branch tracks it), `checked-out`, or `unmerged`.
  - `ambiguous`: no definite reason to keep it, but integration is not verified, for example `post-merge-changes`, `pr-evidence-unavailable`, `merged-into-<base>`, `missing-directory` or `no-integration-target`. These are reported, never deleted.
- Integration `evidence` for a branch is one of `ancestor` (its tip is reachable from the target), `patch-equivalent` (every commit has a patch-equivalent commit in the target, as after a rebase merge), or `merged-pr#<n>` (a pull request into the default branch was merged and its head equals, or contains, the local tip). A local tip with commits on top of the merged head is `post-merge-changes`.
- Protected and persistent branches are the default branch and names such as `main`, `master`, `develop`, `gh-pages`, `production`, `staging` and `release/*`, `dist*`, `deploy*`, `hotfix/*`. Age and closed pull requests never make a candidate.
- When pull requests cannot be read (no GitHub origin, `gh` unavailable), no branch or branch worktree is a candidate; the report says so in a diagnostic.
- `remoteTracking.stale`: remote-tracking references whose remote branch is gone (`git remote prune --dry-run origin`).
- `space`, in bytes of disk usage, measured without following symlinks. Each inode counts once across the whole report; hard-linked files (for example a package manager's shared store) are listed as `sharedBytes`, not as reclaimable.
  - `worktrees`: linked worktree directories; `reclaimableBytes` is the candidates' share.
  - `gitObjects`: the object store; `reclaimableBytes` is Git's `size-garbage` only.
  - `buildOutputs` and `dependencyCaches`: ignored directories of the main worktree with known names (`target`, `dist`, `build`, `.next`, `coverage`, ... and `node_modules`, `.venv`, `.gradle`, ...). Reported only; `reclaimableBytes` is always 0.

## Apply

`--apply` builds the report, then:

1. `git fetch --prune origin` and lists the pruned remote-tracking references.
2. Builds a fresh plan. A candidate of the original plan is acted on only if it is still a candidate with the same head.
3. Revalidates each worktree immediately before removal (same head and branch, not locked, not a symlink, clean) and removes it with `git worktree remove`, never `--force`.
4. Deletes each branch with a compare-and-delete `git update-ref -d refs/heads/<name> <planned tip>`, so a branch that moved after revalidation is kept. A branch still checked out is skipped.
5. Runs `git maintenance run --task=loose-objects --task=pack-refs`.

`data.applied` lists `removedWorktrees`, `deletedBranches`, `prunedRemoteRefs` and `skipped` entries with a reason (`stale-plan`, `checked-out`, `git-refused: ...`). The rest of `data` is the report after applying.

## Limitations

- No `git gc`, reflog expiration, unreachable-object pruning, `git worktree prune`, `git clean` or cache deletion. Reclaiming those bytes is left to the repository's own tooling.
- Missing worktree directories are reported as `ambiguous` (`missing-directory`), not pruned.
- Branches are never rebased or rewritten; rebasing active branches stays with the PR integration mechanics (GIT-008).
- Build outputs and dependency caches are measured only in the main worktree; a linked worktree's outputs are part of its own `bytes`.
- Pull requests from forks are ignored. Open pull requests are read with a limit of 1000 per repository.
- `fleet hygiene` is report-only and skips checkouts whose `.git` is a file (linked worktrees and submodules); their main checkout reports them.
