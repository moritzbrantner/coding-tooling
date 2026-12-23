# Foundation audit

`coding-tooling foundation audit --json` is the read-only mechanical audit for repository-foundation adoption.

It deliberately does not execute repository checks, install dependencies, inspect test adequacy, or mix in heuristic findings. The report classifies each audited surface as one of:

- `adopted` — the repository-owned state is present and structurally valid;
- `missing` — the foundation surface has not been adopted;
- `invalid` — the surface is present but violates its deterministic contract;
- `unsupported` — the surface is present in a form this audit cannot verify without broader execution or parsing.

The first report version covers:

- `.coding-tooling.json` schema and required capability declarations;
- repository-owned capability commands that can be resolved from supported components and explicit overrides;
- environment-v1 config/script shape and declared toolchains (any version or channel is accepted because toolchains track the latest stable release);
- a convention selection that passes `conventions check`, and exact repository-owned executables required by direct convention enforcement;
- Renovate JSON consumer configuration and the shared `coding-agent-conventions` preset.

Convention adapter composition into repository-owned lint/format commands is reported as diagnostic evidence, not as foundation invalidity. Coding-tooling enforces installed convention rules directly; a workspace package is not required to invent its own lint command merely so the adapter can compose into it. Missing or invalid executables needed by direct convention enforcement remain blocking.

This result is intended as the stable read-only input for fleet reporting and `platform-upgrader boring-foundation-v1`. Mutation remains owned by the upgrader; heuristic repository analysis remains a separate capability.
