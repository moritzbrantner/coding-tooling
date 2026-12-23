# Repository agent guidance

This file contains repository-specific guidance for coding agents working in `coding-tooling`. `conventions.json` selects the shared modules from `coding-agent-conventions`; read the current rules there (`coding-tooling conventions resolve` lists them) and do not copy them here.

## Tooling

- Use the latest stable Bun; `package.json` declares no `packageManager` (BUN-001, owner decision 2026-11-23). `bun.lock` stays committed and installs use `--frozen-lockfile`.
- Prefer repository-declared scripts and capabilities over invented commands.
- Run cheap deterministic checks before broader validation: `bun run format:check`, `bun run lint`, `bun run typecheck`, then `bun run test`.
- Before finalizing a change, run `bun run check` and `bun run findings`.

## Repository boundaries

- Treat `fixtures/` as test data, not production components or repository toolchains.
- Keep the GitHub Pages preflight conservative and structural; it must not imply behavioral correctness, security, coverage, or runtime-performance guarantees.
- Keep local CLI analysis authoritative for conformance, findings, environment verification, validation execution, and mutations.
- Consequential architectural decisions live in [`docs/adr/`](docs/adr/) (artifact size evidence, controlled performance runner); read the relevant ADR before changing those subsystems.

## Authority boundaries

- Owns: `coding-tooling/deterministic-evidence`, `coding-tooling/validation-selection`, `coding-tooling/pr-integration-mechanics`, `coding-tooling/fleet-metadata`
- Adapts: `coding-agent-conventions/policy`, `coding-agent-skills/procedures`
- Non-authoritative: `product-domain-semantics`, `human-architecture-decisions`
- Prohibited write-back: remote or browser analysis must not mutate repository state except through an explicit authoritative local command

## Decision Atlas owner intent

For the approved Decision Atlas product contract, consult [`docs/decisions/atlas.md`](docs/decisions/atlas.md). Prefer `bun src/daq-cli.ts find <words>` (or `get <ID>` / `questions`) to retrieve relevant entries before reading the entire source. Queries use explicit local evidence; they do not discover or approve new decisions. It contains only Decisions and Questions; it is an owner-authored intent record, not an output of this tooling. Do not infer approval, rename IDs, or create a second decision authority while implementing its indexer.

## Change discipline

- Add or update tests for behavioral changes.
- Do not weaken deterministic checks merely to silence findings; fix the source or make the analysis boundary explicit.
- Preserve machine-readable schemas and CLI output contracts unless a change explicitly versions or documents them.
