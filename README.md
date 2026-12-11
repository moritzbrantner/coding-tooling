# coding-tooling

Deterministic repository tooling for humans, CI, and coding agents.

This repository contains mechanical operations that should not require an LLM to rediscover or reinterpret them on every task.

## Responsibility boundary

`coding-tooling` answers questions such as:

- What kind of repository/components are present?
- Which validation capabilities are available?
- Which files/components changed relative to a baseline?
- How do I run a declared validation capability?
- Which convention modules are installed and are their managed snapshots intact?
- Which installed convention rules have deterministic tool configuration, and how is that configuration projected into the normal capability that enforces them?
- Is the local environment able to run declared capabilities?
- Which exact source revisions should temporarily replace registry packages during cross-repository development?

It deliberately does **not** decide what task to implement, how an agent should reason, what engineering policy should be, or whether one implementation is semantically preferable. Those concerns belong to callers, `coding-agent-skills`, `coding-agent-conventions`, orchestration, and evaluation respectively.

## Decision Atlas queries

Use `daq` to retrieve relevant Decisions or Questions without loading a whole Atlas into an agent's context:

```sh
bun src/daq-cli.ts find "combat block" --root ../arpg
bun src/daq-cli.ts get 2.2.1
bun src/daq-cli.ts questions --json
```

Use `--index <index.json>` to query a previously generated index, `--topic` to narrow by subsystem, and `--limit` for bounded output. See [Decision Atlas queries](docs/decision-atlas.md#query-with-daq).

## Commands

```bash
coding-tooling inspect [--json]
coding-tooling check <capability> [--component <name>] [--json]
coding-tooling affected [--base <git-ref>] [--json]
coding-tooling doctor [--json]
coding-tooling plan --tier fast [--json]
coding-tooling run --tier fast --report .artifacts/coding-tooling/report.json --strict --json
coding-tooling source-deps activate [--config <path>] [--json]
coding-tooling source-deps status [--config <path>] [--json]
coding-tooling source-deps deactivate [--config <path>] [--json]
coding-tooling agent-capabilities validate [--root <path>] [--json]
coding-tooling agent-capabilities catalog [--root <path>] [--json]
coding-tooling agent-capabilities profile <profile> [--root <path>] [--json]
coding-tooling agent-evals <validate|brief|criteria|report> [--case <id>] [--results <path>] [--root <path>] [--json]
coding-tooling conventions init [module...] [--profile <name>] [--json]
coding-tooling conventions add <module...> [--profile <name>] [--json]
coding-tooling conventions check [--json]
coding-tooling conventions diff [--json]
coding-tooling conventions update [--json]
coding-tooling adoption plan [--root <path>] [--target <path> ...] [--proposal <file>] [--conventions-root <path>] [--json]
coding-tooling adoption apply <group> --approval <hash> [--root <path>] [--proposal <file>] [--tier <name> | --skip-validation] [--json]
coding-tooling adoption portfolio (--fleet-root <dir> | --repo <path> ...) [--conventions-root <path>] [--json]
coding-tooling workflow-profile audit [--root <path>] [--json]
coding-tooling findings [--new|--baseline] [--all] [--json]
coding-tooling remediation plan [--include-baseline] [--json]
coding-tooling hotspots [--root <path>] [--days 21] [--min-commits 5] [--min-lines 800] [--json]
coding-tooling ci durations [--repo owner/name] [--workflow <name|file>] [--runs 10] [--branch <name> | --any-branch] [--event <name>] [--json]
coding-tooling ci reliability [--repo owner/name] [--workflow <name|file>] [--days 14 | --since <date> [--until <date>]] [--max-runs 300] [--branch <name>] [--event <name>] [--annotations <path>] [--json]
coding-tooling performance size [--root <path>] [--baseline <path>] [--report <path>] [--json]
coding-tooling performance applicability [--root <path>] [--json]
coding-tooling performance work [--root <path>] [--evidence <path>] [--json]
coding-tooling performance bindings [--root <path>] [--json]
coding-tooling performance acceptance [--root <path>] [--evidence <path>] [--score <path>] [--json]
```

`hotspots` and `ci durations` are read-only refactor evidence, not gates.
`ci durations` reads the last N successful runs of each active workflow
(default branch unless `--branch`/`--any-branch`; `--event pull_request
--any-branch` covers PR runs) through `gh api` job and step timestamps, without
log scraping. Per workflow it reports median, p90 and max wall time (first job
created to last job completed), summed queue time (job created to runner start)
against summed runner time, the most common critical path (inferred from
timestamps, since the API does not expose `needs`), and the slowest jobs and
steps. `--repo` defaults to the repository `gh` resolves from `--root`; without
`--json` it prints a table.

`ci reliability` is read-only evidence over a time window, not a gate and not a
fleet-wide rate. It groups every attempt by workflow, event and exact head SHA,
so a rerun stays on its head and a later green head never recovers an earlier
one. It reports first-attempt success among completed, applicable heads (with
the denominator, split by pull request or default branch and bot or human);
queued, in-progress, skipped and cancelled first attempts are excluded and
counted. It also reports first-red-to-green delay per head and, separately, per
pull request across heads; heads still red; runner time per merged pull request
(job timestamps, not billing); and failure incidents with their first failing
job and step, normalized fingerprint, URLs, attempts and timestamps.

Categories follow `AGENT-011`: `candidate-regression`, `pre-existing-baseline`,
`test-harness`, `environment-infrastructure`, `noisy-performance` and
`unavailable-unknown`. Check annotations and the failed step's log only propose
a hypothesis. It is confirmed by independent support:

| Hypothesis                   | Confirmed by                                                                     |
| ---------------------------- | -------------------------------------------------------------------------------- |
| `environment-infrastructure` | green same-head retry, same failure on the default branch, GitHub billing report |
| `noisy-performance`          | green same-head retry, same failure on the default branch                        |
| `test-harness`               | same failure on the default branch                                               |
| `pre-existing-baseline`      | same failure on the default branch                                               |
| `candidate-regression`       | passing default branch and the failure reproduced on the same head               |

A maintainer annotation confirms any category. Pass a file with
`--annotations`; each entry needs `runId` or `fingerprint`, plus `category` and
`annotator`:

```json
{
  "schemaVersion": "coding-tooling/ci-failure-annotations/v1",
  "annotations": [
    { "runId": 123, "category": "test-harness", "annotator": "maintainer", "reference": "#396" }
  ]
}
```

A confirmed category attributes one failure; it does not prove the code free of
defects, and a green rerun never waives a deterministic gate (`TEST-012`).
Recurring causes rank confirmed categories only, by wasted runner time and then
red-to-green delay. Coverage warnings report truncated history, inaccessible
logs, missing jobs, no completed attempts and unavailable merge metadata.
`--branch` and `--event` narrow the report while default-branch runs are still
read for base comparison. `--since` and `--until` take `YYYY-MM-DD`, so a report
can be reproduced for a fixed window.

`--report` keeps the requested file as the latest result and retains immutable
copies in its sibling `<filename>.history/` directory. Retrying a failed run at
the same path preserves its captured output; an existing report from before
history support is retained byte for byte. Publishing the latest file uses an
atomic replacement, and a save failure is an error rather than permission to
discard the previous report. Keep this evidence under ignored artifact storage.

`coding-tooling conventions resolve` remains available when callers need direct current-source resolution.

Run directly during development with Bun:

```bash
bun src/router.ts inspect --json
```

### Global install

`src/router.ts` is the single entrypoint (`package.json` `bin`). Link the global
bin straight at the checkout so it always runs the current `main`:

```bash
ln -sfn "$PWD/src/router.ts" ~/.bun/bin/coding-tooling
```

`bun link` / `bun add -g` snapshot the `bin` path at install time. An older
link that still points at `src/cli.ts` keeps working because running `cli.ts`
directly forwards to the router.

### Coding-agent utilities

The repository's `mise.toml` also defines a compact set of common CLI utilities
for agents. To make them available in **all** local repositories, install the
managed global mise fragment with `./toolbox/install-global.sh --install`.
For noninteractive agents, prefix the launch command with
`/path/to/coding-tooling/toolbox/with-agent-tools.sh`.
Alternatively, build the optional Docker toolbox to use the same utilities in
a disposable container. Neither option changes the repository's CI toolchains.
See [common coding-agent CLI tools](docs/agent-tools.md) for the list, setup,
verification, and Docker commands.

## Repository adoption

`coding-tooling adoption` makes adopting the current shared conventions and correctly scoped instruction files ([REPO-022](https://github.com/moritzbrantner/coding-agent-conventions/blob/main/conventions/repository/README.md)) a reviewable, per-repository migration. Policy authority stays in `coding-agent-conventions`; architecture, local rules and exceptions stay with the repository owner. The tool reports deterministic evidence and applies only groups the owner approved by hash.

### Plan (read-only)

```sh
coding-tooling adoption plan --json
coding-tooling adoption plan --target crates/api --target web --json   # also resolve this task's instruction chain
```

The plan reports:

- **Conventions:** each module's recommendation (technology-backed or discretionary, with component evidence), approved selection (`conventions.json`), installed snapshot and freshness (`stale`), plus foundation prerequisites and enforcement state. It never removes a selected module.
- **Exceptions:** `taskKnowledge.exceptions` with source availability and whether the rule exists. Exceptions are always preserved.
- **Instructions:** every `AGENTS.md`/`CLAUDE.md`, package/crate boundaries from `package.json` and Cargo `[package]` manifests (including workspace members), canonical context roots (REPO-009), and instruction chains for the repository, each boundary, a cross-boundary task and any `--target`. Chains reuse task-inspection discovery.
- **Review diagnostics:** literal duplicates of inherited or sibling guidance, verbatim copies of shared convention rules, broken or escaping links and `@` imports, `CLAUDE.md` imports other than `@AGENTS.md`, nested scopes without manifest evidence, unlinked canonical context, unresolved exceptions, and unsafe, untracked or dirty files. These are review candidates, not proof of a semantic conflict.

### Groups

Each group has its own approval hash. The hash binds the group's exact changes (including the full text of instruction files) and the content hashes they were derived from.

| Group                    | Changes                                                                                                                                                                                                            |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `technology-conventions` | Adds modules for detected technologies                                                                                                                                                                             |
| `review-conventions`     | Adds discretionary modules                                                                                                                                                                                         |
| `refresh-conventions`    | Refreshes a stale `.conventions/` snapshot                                                                                                                                                                         |
| `instructions`           | Creates missing `CLAUDE.md` adapters and a root `AGENTS.md` scaffold built only from discovered commands, boundaries and context; replaces a `CLAUDE.md` whose every line already appears in its `AGENTS.md` chain |
| `boundary-scaffolds`     | Creates nested `AGENTS.md` stubs (name, manifest, validation commands) for manifest-evidenced boundaries; approve only where the boundary is meaningful                                                            |
| `claude-migration`       | Moves a substantive `CLAUDE.md` verbatim into an absent colocated `AGENTS.md` and leaves `@AGENTS.md`                                                                                                              |
| `proposal`               | Applies an agent- or owner-authored relocation (`--proposal <file>`)                                                                                                                                               |

The `toolchain` group comes before convention groups when installed or candidate rules need oxlint, oxlint-tsgolint or (for a root package without `format:check`) oxfmt, and the repository does not declare them. It adds coding-tooling's own exact, validated versions as devDependencies to the package that owns installation (the workspace root when there is one), adds `lint`/`lint:fix`/`format:check`/`format:write` scripts only where none exist, and runs the repository's install command (`bun install`, `npm install`, `pnpm install`, `yarn install`, or `npm install --no-package-lock` when the repository keeps no lockfile) so CI installs the same tools. A lint script that runs another linter is reported as `adoption-toolchain-other-linter`: convention oxlint rules still run, but the package has two linters until it migrates. Repositories without a JavaScript package manager may pin such tools in `mise.toml` instead; TypeScript and JavaScript convention rules only apply to package components, so the toolchain group always targets `package.json`.

Convention groups also list `newEnforcement`: rules the group would start enforcing, their tool prerequisites (for example `oxlint-tsgolint` for type-aware rules), and a read-only count of current violations from running oxlint, clippy (with `--message-format=short`) or builtin checks without fixes. Capability rules are described but not run; a clippy rule that cannot check (for example `--frozen` without a committed `Cargo.lock`) is `unavailable` with the reason. Missing tools and rules that would fail are review diagnostics. These counts are informative and are not part of the approval hash.

`conventions.authority` reports whether the convention authority checkout is current against its upstream tracking branch, using only local refs (run `git fetch` there first; the plan never touches the network). A checkout behind or diverged from its upstream yields `adoption-authority-behind`, and uncommitted authority changes yield `adoption-authority-dirty`: REPO-018 requires adopting from the current authority, so update it before applying convention groups.

A substantive `CLAUDE.md` next to an existing `AGENTS.md` is never overwritten. Its unique lines are reported for migration. Dirty or untracked instruction files and convention files are excluded until committed.

### Proposals

Relocating or condensing existing prose is a judgment, so it arrives as an explicit proposal:

```json
{
  "schemaVersion": 1,
  "rationale": "Move CLAUDE.md-only guidance into AGENTS.md",
  "edits": [
    {
      "path": "AGENTS.md",
      "beforeSha256": "<current sha256>",
      "after": "<full new content>",
      "reason": "...",
      "provenance": [{ "path": "CLAUDE.md" }]
    }
  ],
  "retired": [
    { "path": "AGENTS.md", "text": "<removed line>", "reason": "<why it no longer applies>" }
  ]
}
```

Only `AGENTS.md`/`CLAUDE.md` inside the repository can be edited, and `beforeSha256` must match. Every removed substantive line must reappear in the same or a broader scope, or be listed under `retired` with a reason. Moving guidance into a narrower scope is refused.

### Apply

```sh
coding-tooling adoption apply instructions --approval <hash-from-plan>
coding-tooling adoption apply proposal --approval <hash> --proposal proposal.json
```

Apply recomputes the plan and refuses unknown groups, stale approvals, changed content, symlinks and nested checkouts. It creates files exclusively and replaces files atomically per file, then runs the repository's `fast` tier (`--tier`, or `--skip-validation`). It reports the per-file diff, remaining unresolved review items, remaining groups, convention groups blocked by the change it just made (`blockedGroups`: commit first), failed validation checks (`validation.failedChecks`) and follow-up commands. With `--normalize`, apply runs `coding-tooling normalize` after writing the group and before validation, so formatter and lint autofixes that a newly selected module switches on (for example TS-008 import sorting) are applied with the composed convention config; the result reports a `normalization` summary. Without it, a failed `lint` or `format:check` validation suggests `coding-tooling normalize` as the first follow-up. Apply one group at a time and re-plan between groups. Reruns are idempotent: an applied group disappears from the next plan.

### Portfolio (read-only)

```sh
coding-tooling adoption portfolio --fleet-root .. --json
coding-tooling adoption portfolio --repo ../mmorpg --repo ../charts --json
```

The portfolio classifies each selected repository as `not-installed`, `stale`, `missing-prerequisites`, `instruction-gaps` or `manual-review`. It never applies a group, commits or opens pull requests; each repository's adoption is approved, validated and merged in its own PR.

### Limitations

Findings are literal and structural. They do not detect paraphrased duplicates or semantic contradictions, and they do not prove convention compliance. Package/crate boundaries are the only evidence for nested scopes today. Multi-file apply is not a transaction across an I/O failure; use a clean, exclusively owned worktree and review `git diff`.

## Installed conventions

Shared engineering policy is authored in `coding-agent-conventions`. Consumer repositories explicitly select only the modules they use; that selection does not pin a convention revision.

```bash
coding-tooling conventions init react testing-library vitest
```

or with a registry profile:

```bash
coding-tooling conventions init --profile react-app
```

This creates:

```text
conventions.json
conventions.lock.json
.conventions/
  index.md
  configurations.json
  modules/
```

`conventions.json` is the human-owned module selection. `conventions.lock.json` records the resolved dependency set and content hashes for the local managed cache; it deliberately records no convention source revision. `.conventions/` is a non-authoritative cache that deterministic tooling can consume without network access. The current `coding-agent-conventions` source remains the policy authority.

Do not hand-edit `.conventions/`. Repository-specific policy and exceptions belong in `AGENTS.md`.

### Companion tooling configuration

A convention module may include explicit tool-native companion assets, such as an Oxlint or Oxfmt JSON fragment. The registry associates each executable fragment with a stable rule ID, a supported tool, and an existing semantic capability.

For example, the TypeScript convention `TS-003 — Prefer type over interface` can ship an Oxlint fragment that requires `typescript/consistent-type-definitions` with the `type` option. Installing the TypeScript module vendors and hashes that fragment. There is no separate convention-only verification command: normal `lint` resolution composes the repository's Oxlint config with the installed convention requirement and invokes the existing lint command with the resulting explicit config.

The same seam applies to `format:check` for Oxfmt fragments. Hooks, CI, agents, or local workflows that delegate to `coding-tooling` semantic capabilities therefore inherit deterministic convention enforcement automatically.

Composition is structural and conservative:

- repository configuration may add unrelated settings;
- installed convention requirements cannot be silently disabled or weakened;
- incompatible values produce a deterministic `convention-config-conflict` instead of relying on config precedence;
- fragments from modules that are not installed do not apply;
- repositories without executable convention fragments retain their previous capability commands unchanged.

Effective merged configs are generated as deterministic temporary artifacts and passed through the supported tool's explicit config-path option. They are not another human-authored policy source and do not change the locked `.conventions/` snapshot.

Some installed rules include small JSON enforcement sidecars authored next to the convention. `coding-tooling run` consumes those descriptors before repository validation commands. It can run focused Oxlint or Clippy checks, perform a small set of structural checks, or require a semantic capability for a validation tier. The rule semantics remain owned by `coding-agent-conventions`; `coding-tooling` only executes the declared deterministic mechanism.

`coding-tooling install prepare` (used by the action's `install-mode: auto`) acquires dependencies before that enforcement runs: `bun install --frozen-lockfile` or `npm ci` for locked packages, and `cargo fetch --locked` for every selector-matched Rust component with a committed `Cargo.lock`, so frozen Clippy sidecars work on a fresh runner. Repositories that declare `cargo.localOnly` in `.coding-tooling.source-deps.json` keep Cargo resolution in the source-aware pipeline. The `install plan --json` contract is `planVersion: 2`; version 2 added the `cargo` manager.

Validation is fail-fast: convention checks and tier capabilities run in deterministic order and stop after the first failure or unavailable required enforcement. This makes the cheap-before-expensive validation policy executable rather than advisory.

### Refreshing the local convention cache

The selected modules always refer to the current shared convention authority. The local managed files are only a cache:

```bash
coding-tooling conventions diff
coding-tooling conventions update
```

`diff` compares the cache with the current registry source without mutating the repository. `update` rematerializes the selected modules from that source and refreshes cache-integrity metadata. A newly exposed incompatibility is repaired in the consumer or documented as a narrow repository-local exception; it is not handled by freezing an older convention revision.

### Checking policy installation

```bash
coding-tooling conventions check
```

The check is intentionally narrow. It verifies the manifest/cache-integrity relationship and detects local drift in managed convention files, including companion assets and their installed configuration metadata. It does not claim that the cache is the current policy source. It does **not** run formatters, linters, analyzers, tests, architecture checks, convention enforcement, or the repository's normal CI commands. Those checks remain the normal semantic capabilities; when they are executed, applicable convention configuration is composed automatically, and `coding-tooling run` performs executable enforcement as part of validation.

Commands that need registry content (`init`, `add`, `diff`, `update`) discover `coding-agent-conventions` from an explicit `--conventions-root`, `CODING_AGENT_CONVENTIONS_ROOT`, the shared Moenarch environment registry, or a sibling checkout. `check` needs only the committed consumer files and therefore works offline.

## Workflow profile drift

Maintained repositories may commit `.github/workflow-profile.json`, resolved from the canonical `reusable-workflows` profile catalog by `platform-upgrader`.

```bash
coding-tooling workflow-profile audit --json
```

The audit is offline and non-mutating. It compares the declaration's canonical workflow paths and explicit reasoned exceptions with the actual `.github/workflows/*.yml|*.yaml` files. Missing canonical callers, undeclared extra workflows, malformed declarations, and ambiguous exceptions fail deterministically. It does not infer which profile a repository should use and does not interpret validation semantics.

## Source development mode

Cross-repository feature work should not require publishing intermediate Cargo packages. A consumer can commit `.coding-tooling.source-deps.json` with exact source revisions and use `source-deps activate` to materialize a managed local `.cargo/config.toml` containing Cargo source patches.

The declaration may include a sibling checkout path. When that checkout exists, coding-tooling verifies its Git `HEAD` against the declared revision before using it. Otherwise it emits an exact Git-revision patch. `deactivate` removes only configurations generated by coding-tooling and refuses to touch unrelated Cargo configuration.

Source mode proves a development graph. Release verification remains separate and must deactivate source overrides before proving registry-only resolution. See `docs/source-development-mode.md`.

## Capabilities

Capabilities are stable semantic names; concrete commands are repository-specific.

Current names:

```text
format:check
lint
typecheck
build
test
test:unit
test:integration
test:integration:workflow
test:e2e
test:e2e:smoke
test:accessibility
test:visual
package:check
dependencies:audit
benchmark
benchmark:smoke
profile:runtime
profile:hotspots
profile:memory
load:smoke
storybook:check
web:audit
template:smoke
```

- `test:integration:workflow` verifies multi-operation or business-workflow integration without requiring the browser/full-system boundary of E2E.
- `test:e2e:smoke` checks a deliberately small end-to-end suite for critical paths; it is separate from a full `test:e2e` suite.
- `test:accessibility` runs deterministic automated accessibility checks. It does not replace manual accessibility review.
- `test:visual` runs deterministic visual-regression or visual-contract checks.
- `package:check` validates the package or release shape without publishing, such as metadata, a pack dry-run, or an API/package surface check.
- `profile:runtime` invokes a repository-declared representative runtime scenario.
- `profile:hotspots` invokes a repository-declared source-level CPU/hotspot scenario.
- `profile:memory` invokes repository-declared memory/resource evidence; it does not collapse RSS, retained heap, allocations, or GC into one metric.
- `load:smoke` invokes a bounded repository-owned HTTP/service workload through a declared profiler. It is distinct from correctness E2E, benchmarks, and stress tests. See [service load smoke](./docs/load-smoke.md).

For JavaScript/TypeScript components, declared package scripts are preferred over invented commands. When an installed convention has an applicable supported tool fragment, `coding-tooling` preserves that normal semantic capability but injects the deterministic effective config into the selected formatter/linter invocation. Rust and .NET use conservative built-in commands where semantics are mechanically clear.

External deterministic tools may be wired through `capabilityCommands`. `coding-tooling` invokes the declared command but does not own the external tool's policy semantics; applicable convention fragments still have to match a supported deterministic adapter before they can be enforced.

Profiler capabilities are intentionally stricter about discovery than ordinary ecosystem defaults: a language/framework or installed profiler executable does not make profiling available. The repository must declare the scenario through a package script or `capabilityCommands`. This keeps missing or unsupported collector evidence visible instead of inventing a generic profile command that measures no representative workload.

The convention-backed gate capabilities deliberately use canonical repository scripts: `storybook:check`, `web:audit`, and `template:smoke`. A module that installs the corresponding convention can make that capability required for its full validation tier without embedding Storybook, Lighthouse, or template-specific orchestration inside coding-tooling.

External deterministic tools may be wired through `capabilityCommands`. `coding-tooling` invokes the declared command but does not own the external tool's policy semantics; applicable convention fragments still have to match a supported deterministic adapter before they can be enforced.

## Capability catalog

The machine-readable capability catalog and family contracts describe validation tiers, artifact conventions, opt-in performance work, and baseline requirements.

General coding-agent capabilities are sourced from `coding-agent-skills`. The `agent-capabilities` command family validates that source, derives its catalog, and resolves named profiles; it does not own or reinterpret reasoning procedures.

The `agent-evals` command family handles the deterministic parts of behavioral evaluation for `evals/cases/*.md` and calls no model. `validate` checks case structure and capability references. `brief` emits only a case's task, given facts, and capability sources, so a caller's agent can attempt it blind. `criteria` gives a judge the indexed checklist and the case digest. `report` scores judged results and rejects results for a different case revision, incomplete judgments, or entries without evidence. The caller runs the agent, judges its answer, and keeps any run history.

## Design rules

1. Deterministic operations only; no LLM calls.
2. Machine-readable output is a first-class interface.
3. Checks must not silently mutate source code.
4. A missing capability is different from a failed capability.
5. Engineering policy stays in `coding-agent-conventions`; this repository may install it, deterministically project explicitly declared tool-native fragments into existing capabilities, and execute only explicitly declared deterministic enforcement, but must not invent policy.
6. Repository-specific policy stays in consumer repositories.
7. Outer agent lifecycle/orchestration stays outside this repository.
8. Prefer repository-declared commands over guessed ecosystem defaults when semantics could differ.
9. Source dependency activation may generate only explicitly managed local configuration and must never publish packages or change package versions.
10. Convention tooling adapters are a small closed set with structural merges and explicit conflicts; do not introduce arbitrary executable hooks or a universal policy DSL.

## Landscape boundaries

```text
coding-agent-skills          coding-agent-conventions
  reusable procedures          shared engineering policy
          │                      + tool-native fragments
          │                              │
          │                        managed cache
          │                              │
          └──────────────┬───────────────┘
                         ▼
                    coding agent
                         │
                         ▼
                    coding-tooling
        deterministic mechanics + config composition
```

- `agent-contracts` owns neutral cross-repository envelopes.
- `coding-agent-skills` owns reusable reasoning procedures and flows.
- `coding-agent-conventions` owns shared engineering policy, tool-native policy fragments, and its installable registry.
- consumer `AGENTS.md` files own repository-specific guidance and exceptions.
- `coding-tooling` owns deterministic discovery, validation, convention module selection/cache integrity, supported config composition, and source-dependency mechanics.
- `runtime-profiler` owns runtime capture.
- Moonlight owns candidate evaluation.
- the global work loop (`moritzbrantner/dotfiles` `skills/work-loop`) selects work from GitHub issues; there is no other coordination layer.

The collaboration arrows are not hard package dependencies. `coding-tooling` remains useful without the other repositories; operations report unavailable inputs rather than making unrelated commands depend on the whole landscape.
