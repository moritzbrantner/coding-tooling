# CLI contract

The CLI is a deterministic interface for humans, CI, coding agents, and higher-level orchestration.

## Commands

```bash
coding-tooling inspect [--target <path>...] [--component <name>...] [--task-kind <kind>] [--task-context] [--policy-context <path>] [--config <path>] [--root <path>] [--json]
coding-tooling check <capability> [--component <name>] [--json]
coding-tooling affected [--base <git-ref>] [--json]
coding-tooling doctor [--json]
coding-tooling repository contract [--root <path>] [--execute] [--json]
coding-tooling fleet contracts [--root <path>] [--execute] [--json]
coding-tooling repository hygiene [--root <path>] [--apply] [--json]
coding-tooling fleet hygiene [--root <path>] [--json]
coding-tooling performance size [--root <path>] [--baseline <path>] [--report <path>] [--json]
coding-tooling performance applicability [--root <path>] [--json]
coding-tooling fleet performance [--root <path>] [--json]
coding-tooling plan --tier <name> [--component <name>] [--config <path>] [--json]
coding-tooling run --tier <name> [--component <name>] [--config <path>] [--report <path>] [--strict] [--json]
coding-tooling conventions init [module...] [--profile <name>] [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
coding-tooling conventions add <module...> [--profile <name>] [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
coding-tooling conventions check [--root <path>] [--json]
coding-tooling conventions diff [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
coding-tooling conventions update [--root <path>] [--conventions-root <path>] [--registry <path>] [--json]
coding-tooling conventions resolve [--root <path>] [--config <path>] [--conventions-root <path>] [--registry <path>] [--json]
```

`conventions resolve` provides direct resolution from the current shared convention source. Module-managed consumers use `conventions.json` for explicit module selection; a committed `.conventions/` is only a cache, and [live consumers](#live-consumers) do without it.

Repository and fleet contracts validate declared purpose, ownership, exclusions, bootstrap and Pages applicability. Execution requires an explicit `--execute` and verifies an exact clean checkout. See [repository contracts](./repository-contracts.md) for declarations, statuses and provenance.

[Repository hygiene](./repository-hygiene.md) reports reclaimable space and, only with `--apply`, removes verified-disposable task worktrees and branches.

The read-only [performance applicability audit](./performance-applicability.md) reports supported, applicable-missing, unsupported-environment and not-applicable scenario wiring separately from execution and measured performance.

## Stable capability names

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
size:budget
performance:work
storybook:check
web:audit
template:smoke
```

A capability name describes semantics, not an ecosystem command. The implementation maps it to a repository-declared or mechanically safe command.

`dependencies inspect [--component <name>] [--config <path>] [--json]` collects static direct-dependency and declared process/service-boundary evidence. Its versioned report and explicit coverage limits are documented in [dependency inspection](./dependency-inspection.md).

An explicit nonempty `capabilityCommands["."]` declaration creates a root component with `kind: "repository"` and no language technologies when no language component already owns the root. This additive component kind lets Markdown/Shell or other componentless repositories expose deterministic validation without a fake package manifest. Existing language components retain their identities and command override behavior. Nested language components remain separate; empty or non-root declarations do not create a repository scope. Planning, strict execution, capability checks and conformance use the declared root commands, including an alternate `--config` path where supported.

- `test:integration:workflow` verifies multi-operation or business-workflow integration without requiring the browser/full-system boundary of E2E.
- `test:e2e:smoke` is a deliberately small end-to-end critical-path suite, distinct from `test:e2e`.
- `test:accessibility` is deterministic automated accessibility validation; manual review remains separate.
- `test:visual` is deterministic visual-regression or visual-contract validation.
- `package:check` validates package or release shape without publishing.
- `profile:runtime` captures a repository-declared representative runtime scenario.
- `profile:hotspots` captures source-level CPU/hotspot evidence for a repository-declared scenario.
- `size:budget` measures explicitly selected built artifact bytes with repository-owned budgets. See [size evidence](./size-evidence.md) for base-branch comparison and comparability semantics.
- `performance:work` emits `coding-tooling/work-evidence/v1` deterministic work counters for the operations declared in a schemaVersion 2 performance contract; `coding-tooling performance work` verifies them. See [operation work complexity](./work-complexity.md).
- `coding-tooling performance bindings` (`coding-tooling/work-contract-bindings/v1`, read-only) reports which public operations bind to each work-contract operation, in preference order: an operation's `publicContract` surface id, an OpenAPI `operationId` equal to the operation id, or a source-adjacent comment marker `@coding-tooling-work <operation-id>` directly above the declaration (Rust `///`/`//`, TypeScript/JavaScript `/** */`/`//`). Markers carry only the id; budgets stay in `.performance/contract.json`. Failure diagnostics: `work-binding-duplicate`, `work-binding-unknown`, `work-binding-stale`, `work-binding-mismatch`, `work-binding-malformed`; a missing contract is `unavailable`. Bindings are declaration provenance, never execution evidence; `performance work` still matches evidence by operation id only.
- `coding-tooling performance history` (`coding-tooling/performance-history/v1`, read-only) reads each scenario's optional `controlled.history` runtime-profiler score-history document from git objects (`origin/<branch>`, then the local branch) and classifies the newest matching entry as `comparable` (scored) or `incomparable`. Exit `0` when all are available, `2` when any is unavailable, `1` for a missing or invalid contract. See [controlled performance history](./performance-history.md).
- `coding-tooling performance acceptance [--root <path>] [--evidence <path>] [--score <path>]` (`coding-tooling/performance-acceptance/v1`, read-only) reports five verdicts per contract operation (`functional`, `work_growth`, `absolute_work`, `latency_deadline`, `historical_ratchet`). `latency_deadline` compares an operation's optional `latency.maxMs` with the newest recorded runtime-profiler statistic for the bound scenario. Exit `1` when an authoritative verdict fails or the contract is missing or invalid, `2` when a verdict is unavailable and none failed, `0` otherwise. See [performance acceptance](./performance-acceptance.md).
- `profile:memory` captures repository-declared memory/allocation/GC evidence. The capability name does not imply that RSS, retained heap, allocations, or GC pauses are interchangeable.
- `load:smoke` invokes a declared bounded HTTP/service scenario; its command reserves exit code 2 for unavailable profiler/collector support. Missing workloads and unsupported execution remain unavailable. See [service load smoke](./load-smoke.md).

Profiler capabilities are never inferred merely from a language, framework, or installed profiler executable. They become available only through an explicit repository package script or `capabilityCommands` mapping. `coding-tooling` executes that declaration; the profiler owns measurement semantics and the repository/evaluator owns thresholds. Unsupported collector environments must be surfaced by the declared command as unavailable/failure evidence rather than silently replaced by a weaker measurement.

## JSON envelope

Every command invoked with `--json` returns exactly one JSON object:

```json
{
  "schemaVersion": 1,
  "operation": "check",
  "status": "passed",
  "durationMs": 123,
  "data": {},
  "diagnostics": []
}
```

`status` is one of `passed`, `failed`, `unavailable`, or `error`.

Exit codes are `0` for passed, `1` for failed, `2` for unavailable or invalid CLI usage, and `3` for tooling/environment errors.

## Validation commands

`inspect` performs mechanical discovery only.

Explicit scope flags add a compact `taskContext` with source pointers, selected policy references, configured focused commands and a distinct completion gate. Lookup does not execute commands or generate configuration artifacts. Missing or unsupported relationships remain partial. See [task-scoped inspection](./task-scoped-inspection.md).

A `Cargo.toml` with a `[workspace]` table is one Rust component that covers its members. Crates matched by its `members` paths or globs, minus `exclude`, are not emitted as separate Rust components. Workspace-root capabilities validate every member explicitly (`cargo fmt --all --check`; `clippy`, `build`, and `test` with `--workspace`) so `default-members` cannot narrow the gate. Nested crates outside the workspace's `members` remain their own components. Implicit membership through path dependencies is not inferred, and package scripts that invoke Cargo are not deduplicated against the Rust component; override either through `capabilityCommands`.

`check` executes one declared deterministic validation capability and must not silently mutate source code. Before executing a supported formatter/linter capability, it also resolves any applicable installed convention configuration fragments and injects their deterministic effective config into the same normal capability command.

`affected` reports facts derived from a Git baseline and repository structure. It does not decide agent policy.

`doctor` diagnoses whether the deterministic toolchain can operate. Repair operations must remain explicit.

`plan` resolves a named validation tier without executing it. `run` executes that plan and may write the full result envelope to `--report`. Both use the same convention-aware capability resolution as `check`.

Report writes retain the requested path as a latest-result alias. Each saved
envelope is first retained in `<report-path>.history/` under an exclusive unique
name, so same-path retries and saves at the same clock instant do not erase raw
failure evidence. A pre-existing report is preserved with its original bytes.
The latest alias is replaced atomically only after retention succeeds; a failed
save leaves the previous alias intact and propagates the error. History files
are evidence, not additional validation results or a change to the envelope
schema. Remove retained history only through an explicit evidence-retention
decision.

The optional `.coding-tooling.json` defines repository validation tiers and explicit capability commands. It should not be used as the primary convention-distribution mechanism for new repositories.

## Installed convention lifecycle

### Live consumers

A repository that commits `conventions.json` but neither `conventions.lock.json` nor `.conventions/` is a live consumer. Every command that needs installed rules (`run`, `conformance`, `foundation audit`, generators and the tool-config adapters) builds the selected modules from the current shared source into `$XDG_CACHE_HOME/coding-tooling/conventions/` (default `~/.cache`) and uses that. If no source can be found the command reports an error; the rules are never skipped silently.

For a live consumer, `conventions check` needs the source and reports `live: true` plus the path of the generated rule `index`; `add` changes only `conventions.json`; `diff` and `update` have nothing to compare or write. The GitHub Action fetches the public source when the consumer is live and `CODING_AGENT_CONVENTIONS_ROOT` is not set.

To convert a repository that still commits a copy, delete `conventions.lock.json` and `.conventions/`. Where `add`, `check`, `diff` and `update` below mention the managed cache or the lock, they describe such a repository. Its unpinned lock format is schema v2: it contains cache-integrity metadata and deliberately does not pin a convention source revision. Legacy revision-pinned v1 locks remain readable and are rewritten as v2 on refresh.

### `conventions init`

Creates `conventions.json` with the selected modules or profile, which makes the repository a live consumer. It writes no copy of the rules.

The command is idempotent: if the repository is already initialized, it returns the existing selection without overwriting it.

### `conventions add`

Adds modules, resolves their dependencies from the current `coding-agent-conventions/registry/registry.json`, rematerializes the managed cache, and refreshes the lock.

A module selection is explicit. Technology inference is not used to silently change the installed policy set.

Modules may declare explicit companion `assets` and executable `configurations`. Assets are ordinary source-controlled tool-native text files such as JSON, JSONC, TOML, or dotfiles. Executable configuration metadata associates a declared asset with an installed stable rule ID, a supported deterministic tool, and an existing semantic capability.

The installed snapshot contains `.conventions/configurations.json`, which records only the resolved executable metadata for installed modules. It is managed and hashed like every other `.conventions/` file.

### `conventions check`

Works without access to the source registry. It verifies local cache integrity:

- `conventions.json` exists and is valid;
- `conventions.lock.json` exists and is valid;
- the manifest selection matches the lock selection;
- every managed `.conventions/` source, companion asset, and metadata file matches its recorded SHA-256 hash;
- no unexpected managed files have appeared.

For response compatibility, `data.sourceRevision` remains present: it reports the historical revision for a legacy v1 lock and `null` for an unpinned v2 lock. The command does not prove convention freshness and does not run formatters, linters, analyzers, tests, or architecture checks. Current policy is resolved from `coding-agent-conventions`; the local cache is not a version authority. Those checks remain normal repository capabilities. Installed executable convention fragments are consumed when those normal capabilities are planned or executed; there is no separate convention-verification capability that callers must remember to add.

### `conventions diff`

Requires access to the current conventions source. It resolves the selected modules against the current registry and reports changed managed files and lock-metadata drift across the schema, requested modules, resolved modules, and cached file hashes, including companion assets and executable metadata, plus the current source revision for observability. The deprecated `data.installedRevision` field remains present for response compatibility: it contains the legacy v1 lock revision or `null` for v2. It does not mutate the consumer repository.

### `conventions update`

Requires access to the current conventions source. It rematerializes the currently selected modules, companion assets, and executable metadata from the current registry and refreshes `conventions.lock.json`.

This refresh updates the local cache; it does not opt the repository into a new convention version because convention revisions are not pinned. If current policy exposes an incompatibility, fix the consumer or record a narrow repository-local exception.

### Registry source discovery

Commands that need registry content resolve the source checkout in this order:

1. `--conventions-root`;
2. `CODING_AGENT_CONVENTIONS_ROOT`;
3. the `coding-agent-conventions` entry in the shared Moenarch environment registry;
4. a sibling `coding-agent-conventions` checkout.

`conventions check` needs a source only for a live consumer.

## Convention configuration projection

Installed executable fragments are inputs to existing capabilities, not a second execution system.

For each applicable package component and semantic capability, `coding-tooling`:

1. detects the supported tool already selected by the repository-declared capability command or package script;
2. reads the nearest supported repository tool configuration;
3. loads all applicable installed convention fragments for that tool/capability;
4. structurally composes the effective configuration;
5. rejects incompatible settings with `convention-config-conflict` rather than silently weakening policy;
6. writes a deterministic temporary effective config keyed by content hash;
7. invokes the normal capability command with the tool's explicit config-path and nested-config-disable arguments.

The initial adapters are Oxlint for `lint` and Oxfmt for `format:check`. The adapter set is deliberately closed and deterministic; arbitrary shell hooks or a universal convention DSL are out of scope.

A repository with no applicable executable convention fragments receives exactly its previous capability command. A fragment from an uninstalled module cannot apply. If applicable fragments exist but the normal capability does not resolve to exactly one supported tool adapter, capability resolution fails clearly instead of silently ignoring the policy.

Effective configs are transient execution artifacts. They do not modify repository source or the locked `.conventions/` snapshot.

## Managed and local policy

`.conventions/` contains a managed local cache and must not be hand-edited. Its hashes protect cache integrity; they do not pin the shared policy revision.

`.conventions/index.md` is the cheap entry point for humans and agents. It contains a deterministic rule briefing built from each installed `## ID — Title` heading and that rule's first authored bullet, followed by links to the full managed module files and a separate companion-asset section. Stable IDs are de-duplicated in the briefing, so detailed documents may expand a rule without repeating it in the hot-path summary.

The briefing is navigation, not a second policy source: its wording is extracted directly from cached convention files. The current shared `coding-agent-conventions` source remains authoritative when policy freshness or ambiguity matters.

Repository-specific semantics, commands, architecture boundaries, and deliberate exceptions belong in repository-local guidance such as `AGENTS.md`. Repository tool configuration may add non-conflicting settings, but it may not accidentally override an installed convention requirement through config precedence.

`coding-agent-skills` owns reusable reasoning procedures. Skills may read installed conventions but should not copy policy text.

## Direct current-source resolution: `conventions resolve`

This command discovers the current shared checkout, infers technologies, and returns applicable convention files without copying them. Module-managed repositories should continue to declare their intended module set in `conventions.json`; direct resolution does not replace that explicit selection.

## Boundary with orchestration

This CLI does not create agent runs, retry models, schedule work, choose candidate branches, or own worktree lifecycle. Those concerns belong to the outer orchestrator.
