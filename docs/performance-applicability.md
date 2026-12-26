# Performance applicability audit

`coding-tooling performance applicability --root <repository> --json` reports a read-only component audit. `coding-tooling fleet performance --root <fleet-directory> --json` uses the existing fleet authority graph and repository metadata. Active, stable, maintenance and experimental repositories remain visible; retiring/archived repositories are excluded. Missing maintained-status metadata remains visible with a diagnostic rather than silently disappearing.

The v1 report separates four states:

| State                     | Evidence                                                                                                                                                                  |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `supported`               | A repository-owned representative scenario links an available capability command, a regular local source file, and available declared platform/tool prerequisites.        |
| `applicable-missing`      | Shape or an owned workload role indicates applicability, but representative wiring is absent/incomplete. An installed collector or capability name alone is insufficient. |
| `unsupported-environment` | Wiring exists but a declared platform or tool prerequisite is unavailable.                                                                                                |
| `not-applicable`          | No matching shape/workload role, or an explicit repository-owned exception with a reason.                                                                                 |

The envelope reports successful _analysis_, not passing performance. Missing scenarios remain visible even when the audit itself passes. Invalid declarations, unknown selectors, missing/broken scenario paths and unreadable component inputs produce `unavailable`; they cannot establish a green performance result. No components means unresolved applicability, not a zero-case success.

## Initial matrix

| Repository/workload shape                                                                    | Applicable families                                                                                   |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| Rust kernels with an explicit role or authored native benches                                | deterministic benchmark smoke, hotspots, memory, distributable size                                   |
| React/web                                                                                    | browser audit, browser trace, runtime, web size; React interactions additionally render budget        |
| ASP.NET Web/declared .NET service                                                            | benchmark smoke (e.g. BenchmarkDotNet), runtime (e.g. EventPipe), memory, load smoke                  |
| Declared service or recognized Axum/Actix/Warp/Rocket/Express/Fastify/Hono/Koa/Nest boundary | runtime and HTTP load smoke                                                                           |
| Expo/React Native                                                                            | startup, frame stalls, runtime memory and native bundle size; collector availability remains explicit |
| Distributable package/native component                                                       | size budget                                                                                           |
| Repository whose `.performance/contract.json` (schemaVersion 2) declares `operations`        | work complexity (see [operation work complexity](./work-complexity.md))                               |
| Root component of a repository with `.github/workflows/*.yml` (role `ci-pipeline`)           | build time                                                                                            |

`build-time` has no repository-owned scenario. Its collector is the built-in `coding-tooling ci durations`, which reads GitHub Actions job and step timings. The family is `supported` when `gh` is on `PATH`, and `unsupported-environment` with `missingTools: ["gh"]` otherwise. Declaring a `build-time` scenario is invalid. Repositories can still opt out with a `notApplicable` entry.

Without `--json`, the command prints a per-component summary. It lists every family that is not `not-applicable`, with its state and either its command, its missing tools or its reason. All `not-applicable` families are summarized on one line.

Shape-based results are conservative applicability candidates, not product/domain decisions. Framework dependencies and authored benchmarks are structural signals; installation does not imply collector support. Repository owners declare exceptions where a family does not materially apply. Memory metrics remain collector-specific; RSS, allocations and retained heap are not interchangeable. The audit neither measures them nor compares thresholds.

## Owned scenario relationships

Optional `.performance/applicability.json` links the existing capability and scenario authorities. It does not define another benchmark workload, collector protocol or performance contract. Keep the scenario's inputs, bounds, metrics and baselines in its existing owner files.

```json
{
  "schemaVersion": 1,
  "components": [
    {
      "component": ".",
      "roles": ["rust-kernel"],
      "scenarios": [
        {
          "family": "hotspots",
          "capability": "profile:hotspots",
          "path": ".performance/scenarios/physics.yaml",
          "tools": ["runtime-profiler", "perf"],
          "platforms": ["linux"]
        }
      ],
      "notApplicable": [
        { "family": "load-smoke", "reason": "This library exposes no service endpoint." }
      ]
    }
  ]
}
```

Selectors use component name or path, with no conflicting selector matches. Families and roles are closed v1 vocabularies. Duplicate/conflicting family declarations, unknown fields, empty exception reasons, path traversal and symlinked scenarios are refused. Source paths are relative to the repository root; no source content or environment values appear in the report. Scenario and declaration hashes, Git revision/dirty state, platform and architecture retain structural provenance.

Family/capability relationships are explicit: benchmark smoke→`benchmark:smoke`; hotspots→`profile:hotspots`; memory→`profile:memory`; browser audit→`web:audit`; browser trace→`profile:runtime`; React render budget→`benchmark`, `profile:runtime` or `test:e2e`; runtime/startup/frame stalls→`profile:runtime`; load smoke→`load:smoke`; size budget→`size:budget`; work complexity→`performance:work`. Declared load commands and built-artifact size capture remain separately invokable capabilities. A build command cannot masquerade as a runtime collector.

The declared capability is resolved through the normal component/config override machinery. Scenario commands must actually invoke the referenced workload; the read-only audit establishes the owned relationship, not execution or a dynamic call graph. Tools are checked for PATH/file availability without launching them. Exact version compatibility, elevated collector permissions, external devices and backend feature availability still require the declared command's own execution evidence. Never infer successful measurement from `supported` alone.

Derived `.cache`, `.artifacts` and `.asset-tooling` trees cannot create production components. Explicitly selecting a disposable consumer directory as the audit root still inspects that consumer normally. Fixture/generated directories remain data rather than toolchains.

## Recognized scenario evidence

The audit structurally recognizes what a declared scenario source produces and reports it as `scenario.kind` (and `scenario.id` when the source names one). Nothing is executed; unrecognized sources report `kind: null` and remain the owner's declared evidence.

| `kind`                           | Source                                                                                                    |
| -------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `runtime-profiler:<target type>` | A JSON/YAML document with `schema_version: runtime-profiler/scenario/v1`; `id` is the scenario identifier |
| `react-render-budget:playwright` | A source importing `react-render-budget/playwright`                                                       |

Some families require a specific kind. A mismatch reports `applicable-missing` with a `performance-scenario-evidence-mismatch` diagnostic (status `unavailable`):

- `browser-trace` requires a `runtime-profiler:browser-journey` scenario whose `collectors` include `browser-chromium`. Lighthouse audits stay `browser-audit`; process-only runtime-profiler scenarios stay `runtime`.
- `react-render-budget` wired through `test:e2e` requires a Playwright spec importing `react-render-budget/playwright`. Render counts are the library's budget assertions, not profiler metrics.
- `startup` and `frame-stall` refuse every runtime-profiler scenario. runtime-profiler has no Expo/mobile adapter; its process or Chromium evidence describes a harness or browser, never device startup or frame stalls. A repository-owned device collector (for example a declared script with its own tools) remains declarable, and without one these families stay `applicable-missing`.

### Planned Expo/mobile collector

Owner decisions of 2026-11-26 on [#157](https://github.com/moritzbrantner/coding-tooling/issues/157). They set the direction; the collector is **not implemented**, and [runtime-profiler#26](https://github.com/moritzbrantner/runtime-profiler/issues/26) tracks the work.

- **First collector ([Q1 = A](https://github.com/moritzbrantner/coding-tooling/issues/157#issuecomment-7202411763)):** Android ADB/Flashlight-style device measurements for Expo/mobile startup and frame stalls. Acceptance checks stay distinct from measured performance evidence. Unavailable device measurements are never shown as passing, and shared CI or emulator timing is not assumed to be controlled physical-device evidence.
- **Ownership ([Q2 = A](https://github.com/moritzbrantner/coding-tooling/issues/157#issuecomment-7202653731)):** the collector is an adapter in runtime-profiler. coding-tooling discovers and invokes the declared startup and frame-stall scenarios through its existing capability mechanism. mobile-analysis stays responsible for acceptance flows and does not duplicate the measurement logic.

## Reproducibility boundary

These are deterministic lookup commands: no benchmark, profiler, source rewrite, baseline update or generated scaffold runs. Collection remains with runtime-profiler/native tools and policy/verdicts with the repository/evaluator. Missing prerequisites remain observable instead of falling back to wall-clock timing or fabricated benchmarks. The audit publishes no performance score and does not prove architecture or behavioral correctness.
