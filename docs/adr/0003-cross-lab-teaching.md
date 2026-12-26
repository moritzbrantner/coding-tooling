# Cross-lab teaching: production authority, independent Pages, pinned lessons

Status: **owner-decided 2026-11-09** (portfolio Decisions 8–10, choice C in each), recorded in [#399](https://github.com/moritzbrantner/coding-tooling/issues/399). This is a fleet-level record. Each lab owns its algorithms, web app and deployment, and reads its own instructions and Decision Atlas before implementing anything here.

## Decisions

### Decision 8 — Production authority with explanatory models (C)

- The real, versioned production implementation or library is the **authority** for functional results and measured comparisons.
- A lab may also provide a simpler educational model or visual explanation, **clearly marked as illustrative and not a substitute for the actual algorithm**.
- Show which implementation produced each trace, chart or result, and avoid unmarked duplicate algorithm forks. Use source links, and check equivalence independently only within clearly stated limits.

### Decision 9 — Independent labs and a central catalog (C)

- Each lab owns its own GitHub Pages/documentation, interactive lessons and revisioned fixtures.
- A lightweight **central discoverability index** links to the labs and topics and does not copy or fork their lesson content.
- The catalog's hosting was **not selected** by this decision: first inventory the existing pages and choose the smallest suitable existing owner. coding-tooling does not become a lesson-content host because the coordination issue lives here.

### Decision 10 — Pinned reproducibility and a current oracle (C)

- Published teaching experiments pin the exact lesson version, producer/library commit or release, fixture data and relevant environment/tool versions, so readers can reproduce the demonstrated result.
- Compare to the **current production implementation** separately when valuable, showing regressions, improvements or behavior changes explicitly. Current results must not silently rewrite the pinned historical lesson.
- Prefer existing local fixtures, test/benchmark tools and per-lab Pages verification. Avoid new mandatory fleet-wide CI jobs, an online execution service or a duplicate runner without a measured need.

## Scope

These decisions alone authorize no new GitHub Pages site, generic education framework, runtime or repository migration.

## State when this was recorded (2026-12-26, agent note)

A shared list of the labs exists as `labCatalog` in the [ui](https://github.com/moritzbrantner/ui) library (`src/lib/lab-catalog.ts`). The issue's end-to-end example has not been confirmed as done: one pinned lesson that uses a production implementation, an explicitly labeled explanatory model, and a separate comparison with the current version.
