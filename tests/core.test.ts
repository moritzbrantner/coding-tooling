import { describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  check as checkCapability,
  discoverComponents,
  planChecks,
  runPlan,
  writeReport,
} from "../src/core.ts";
import type { Capability, ResultEnvelope } from "../src/model.ts";

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "coding-tooling-"));
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({
      name: "fixture",
      scripts: {
        lint: "oxlint .",
        typecheck: "tsc --noEmit",
        "test:unit": "bun test",
        build: "vite build",
        "dependencies:audit": "bun audit",
      },
      devDependencies: { react: "1", vite: "1" },
    }),
  );
  writeFileSync(join(root, "tsconfig.json"), "{}");
  mkdirSync(join(root, "src"));
  return root;
}

function addRustComponent(root: string): void {
  const rust = join(root, "crates", "backend");
  mkdirSync(join(rust, "src"), { recursive: true });
  writeFileSync(
    join(rust, "Cargo.toml"),
    '[package]\nname = "backend"\nversion = "0.1.0"\nedition = "2024"\n',
  );
  writeFileSync(join(rust, "src", "lib.rs"), "");
}

function addConventionEnforcement(root: string, name: string, value: unknown): void {
  const directory = join(root, ".conventions", "modules", "test");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, name), `${JSON.stringify(value, null, 2)}\n`);
}

describe("coding-tooling plans", () => {
  test("discovers semantic package capabilities", () => {
    const root = repository();
    const [component] = discoverComponents(root);
    expect(component.name).toBe("fixture");
    expect(component.technologies).toContain("typescript");
    expect(component.capabilities.lint).toEqual(["npm", "run", "lint"]);
  });

  test("detects TypeScript from tsconfig variants or a typescript dependency", () => {
    const variant = mkdtempSync(join(tmpdir(), "coding-tooling-"));
    writeFileSync(join(variant, "package.json"), JSON.stringify({ name: "web" }));
    writeFileSync(join(variant, "tsconfig.web.json"), "{}");
    expect(discoverComponents(variant)[0]?.technologies).toContain("typescript");

    const dependency = mkdtempSync(join(tmpdir(), "coding-tooling-"));
    writeFileSync(
      join(dependency, "package.json"),
      JSON.stringify({ name: "web", devDependencies: { typescript: "7.0.2" } }),
    );
    expect(discoverComponents(dependency)[0]?.technologies).toContain("typescript");

    const plain = mkdtempSync(join(tmpdir(), "coding-tooling-"));
    writeFileSync(join(plain, "package.json"), JSON.stringify({ name: "web" }));
    writeFileSync(join(plain, "jsconfig.json"), "{}");
    expect(discoverComponents(plain)[0]?.technologies).not.toContain("typescript");
  });

  test("names a root component after the origin remote, not the clone directory", () => {
    const root = mkdtempSync(join(tmpdir(), "scratch-clone-374-"));
    writeFileSync(join(root, "Cargo.toml"), '[package]\nname = "engine"\nversion = "0.1.0"\n');
    expect(discoverComponents(root)[0]?.name).toBe(basename(root));

    mkdirSync(join(root, ".git"));
    writeFileSync(
      join(root, ".git", "config"),
      '[core]\n\tbare = false\n[remote "upstream"]\n\turl = https://github.com/other/fork.git\n[remote "origin"]\n\turl = git@github.com:owner/physics-engine.git\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
    );
    expect(discoverComponents(root)[0]?.name).toBe("physics-engine");
  });

  test("does not discover fixture manifests as repository components", () => {
    const root = repository();
    const fixture = join(root, "fixtures", "sample");
    mkdirSync(fixture, { recursive: true });
    writeFileSync(join(fixture, "package.json"), JSON.stringify({ name: "fixture-sample" }));

    expect(discoverComponents(root).map((component) => component.name)).toEqual(["fixture"]);
  });

  test("discovers declared progressive validation capabilities", () => {
    const root = repository();
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    manifest.scripts["test:e2e:smoke"] = "bun test smoke";
    manifest.scripts["test:accessibility"] = "bun test accessibility";
    manifest.scripts["test:visual"] = "bun test visual";
    manifest.scripts["size:budget"] = "bun run verify-size";
    manifest.scripts["package:check"] = "bun run package-check";
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest));

    const [component] = discoverComponents(root);
    expect(component.capabilities["test:e2e:smoke"]).toEqual(["npm", "run", "test:e2e:smoke"]);
    expect(component.capabilities["test:accessibility"]).toEqual([
      "npm",
      "run",
      "test:accessibility",
    ]);
    expect(component.capabilities["test:visual"]).toEqual(["npm", "run", "test:visual"]);
    expect(component.capabilities["size:budget"]).toEqual(["npm", "run", "size:budget"]);
    expect(component.capabilities["package:check"]).toEqual(["npm", "run", "package:check"]);
  });

  test("creates a deterministic fast plan without treating absent capabilities as requirements", () => {
    const root = repository();
    const plan = planChecks({ root, tier: "fast" });
    expect(plan.checks.map((check) => check.capability)).toEqual([
      "lint",
      "typecheck",
      "test:unit",
      "build",
    ]);
    expect(plan.missing).toEqual([]);
  });

  test("full tier runs each capability only where it is applicable", () => {
    const root = repository();
    addRustComponent(root);

    const plan = planChecks({ root, tier: "full" });

    expect(plan.checks.map((check) => `${check.component}:${check.capability}`)).toEqual([
      "fixture:lint",
      "fixture:typecheck",
      "fixture:test:unit",
      "fixture:build",
      "backend:format:check",
      "backend:lint",
      "backend:test:unit",
      "backend:test:integration",
      "backend:build",
    ]);
    expect(plan.missing).toEqual([]);
  });

  test("attributes same-named coalesced owners individually", () => {
    const root = repository();
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ ...manifest, name: basename(root) }),
    );
    writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers = []\nresolver = "2"\n');
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { shared: ["lint"] },
        capabilityCommands: { ".": { lint: ["node", "scripts/lint.mjs"] } },
      }),
    );

    expect(discoverComponents(root).map((component) => component.name)).toEqual([
      basename(root),
      basename(root),
    ]);
    const plan = planChecks({ root, tier: "shared" });
    expect(plan.checks).toHaveLength(1);
    expect(plan.checks[0]?.components).toEqual([basename(root), basename(root)]);
  });

  test("plans an identical mixed-root invocation once with every owning component attributed", () => {
    const root = repository();
    writeFileSync(
      join(root, "Cargo.toml"),
      '[package]\nname = "fixture"\nversion = "0.1.0"\nedition = "2024"\n\n[workspace]\nmembers = []\nresolver = "2"\n',
    );
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { shared: ["lint", "test:unit"] },
        capabilityCommands: {
          ".": {
            lint: ["node", "scripts/lint.mjs"],
            "test:unit": ["node", "scripts/test.mjs"],
          },
        },
      }),
    );

    const owners = discoverComponents(root).map((component) => component.name);
    expect(owners).toEqual([basename(root), "fixture"]);
    const plan = planChecks({ root, tier: "shared" });
    expect(plan.checks as unknown).toEqual([
      {
        capability: "lint",
        component: basename(root),
        components: owners,
        path: ".",
        command: ["node", "scripts/lint.mjs"],
      },
      {
        capability: "test:unit",
        component: basename(root),
        components: owners,
        path: ".",
        command: ["node", "scripts/test.mjs"],
      },
    ]);
  });

  test("runs a coalesced mixed-root invocation once and reports all owning components", () => {
    const root = repository();
    const marker = join(root, "lint-invocations");
    writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers = []\nresolver = "2"\n');
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { shared: ["lint"] },
        capabilityCommands: {
          ".": {
            lint: [
              "node",
              "-e",
              `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x')`,
            ],
          },
        },
      }),
    );

    const result = runPlan({ root, tier: "shared" });
    expect(result.status).toBe("passed");
    const results = result.data.results as { component: string; components?: string[] }[];
    expect(results.map(({ component, components }) => ({ component, components }))).toEqual([
      { component: basename(root), components: [basename(root), "fixture"] },
    ]);
    expect(readFileSync(marker, "utf8")).toBe("x");
  });

  test("runs adjacent identical commands once while retaining separate capability results", () => {
    const root = repository();
    const marker = join(root, "validation-invocations");
    const command = [
      "node",
      "-e",
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x')`,
    ];
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { repeated: ["lint", "typecheck"] },
        capabilityCommands: { ".": { lint: command, typecheck: command } },
      }),
    );

    const result = runPlan({ root, tier: "repeated", strict: true });
    expect(result.status).toBe("passed");
    expect(readFileSync(marker, "utf8")).toBe("x");
    expect(result.data.results).toEqual([
      expect.objectContaining({ capability: "lint", status: "passed" }),
      expect.objectContaining({
        capability: "typecheck",
        status: "passed",
        reusedProcessFromCapability: "lint",
      }),
    ]);
  });

  test("reexecutes identical commands when an intervening check may change their inputs", () => {
    const root = repository();
    const marker = join(root, "validation-invocations");
    const command = (text: string) => [
      "node",
      "-e",
      `require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(text)})`,
    ];
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { repeated: ["lint", "typecheck", "build"] },
        capabilityCommands: {
          ".": { lint: command("x"), typecheck: command("y"), build: command("x") },
        },
      }),
    );

    const result = runPlan({ root, tier: "repeated", strict: true });
    expect(result.status).toBe("passed");
    expect(readFileSync(marker, "utf8")).toBe("xyx");
    expect(
      (result.data.results as { reusedProcessFromCapability?: string }[]).every(
        (item) => item.reusedProcessFromCapability === undefined,
      ),
    ).toBe(true);
  });

  test("never merges checks that differ in working directory, capability or command", () => {
    const root = repository();
    writeFileSync(join(root, "Cargo.toml"), '[workspace]\nmembers = []\nresolver = "2"\n');
    addRustComponent(root);

    const plan = planChecks({ root, tier: "full" });
    const lint = plan.checks.filter((check) => check.capability === "lint");
    expect(lint).toEqual([
      {
        capability: "lint",
        component: basename(root),
        path: ".",
        command: [
          "cargo",
          "clippy",
          "--workspace",
          "--all-targets",
          "--all-features",
          "--",
          "-D",
          "warnings",
        ],
      },
      { capability: "lint", component: "fixture", path: ".", command: ["npm", "run", "lint"] },
      {
        capability: "lint",
        component: "backend",
        path: "crates/backend",
        command: ["cargo", "clippy", "--all-targets", "--all-features", "--", "-D", "warnings"],
      },
    ]);
    expect(plan.checks.some((check) => "components" in check)).toBe(false);
  });

  test("keeps single-owner checks free of coalesced attribution", () => {
    const root = repository();
    const plan = planChecks({ root, tier: "fast" });
    expect(plan.checks.every((check) => !("components" in check))).toBe(true);
  });

  test("installed conventions can require an additional full-tier capability", () => {
    const root = repository();
    const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
    manifest.scripts["storybook:check"] = "storybook build && storybook test";
    writeFileSync(join(root, "package.json"), JSON.stringify(manifest));
    addConventionEnforcement(root, "STORYBOOK-002.json", {
      schemaVersion: 1,
      ruleId: "STORYBOOK-002",
      enforcement: {
        kind: "capability",
        capability: "storybook:check",
        tiers: ["full"],
      },
    });

    const plan = planChecks({ root, tier: "full" });
    expect(plan.conventionRequiredCapabilities).toEqual(["storybook:check"]);
    expect(plan.checks.map((check) => check.capability)).toContain("storybook:check");
    expect(plan.missing).toEqual([]);
  });

  test("installed convention gates are reported missing when their canonical script is absent", () => {
    const root = repository();
    addConventionEnforcement(root, "LIGHTHOUSE-001.json", {
      schemaVersion: 1,
      ruleId: "LIGHTHOUSE-001",
      enforcement: {
        kind: "capability",
        capability: "web:audit",
        tiers: ["full"],
      },
    });

    const plan = planChecks({ root, tier: "full" });
    expect(plan.missing).toContainEqual({
      capability: "web:audit",
      component: "fixture",
      optional: false,
    });
  });

  test("required capabilities are satisfied across the selected component scope", () => {
    const root = repository();
    addRustComponent(root);
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        requiredCapabilities: ["typecheck"],
      }),
    );

    const repositoryPlan = planChecks({ root, tier: "full" });
    expect(repositoryPlan.missing).toEqual([]);

    const rustPlan = planChecks({ root, tier: "full", component: "backend" });
    expect(rustPlan.missing).toEqual([
      { capability: "typecheck", component: "backend", optional: false },
    ]);
  });

  test("reports a required capability when the selected scope cannot provide it", () => {
    const root = repository();
    addRustComponent(root);
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        requiredCapabilities: ["test:e2e"],
      }),
    );

    const plan = planChecks({ root, tier: "full" });
    expect(plan.missing).toEqual([
      { capability: "test:e2e", component: "selected components", optional: false },
    ]);
  });

  test("classifies unavailable dependency-update evidence as required or optional", () => {
    const root = repository();
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: {
          "dependency-update": [
            "lint",
            "test:integration",
            "dependencies:audit",
            "benchmark:smoke",
          ],
        },
        requiredCapabilities: ["lint", "dependencies:audit"],
        optionalCapabilities: ["test:integration", "benchmark:smoke"],
        capabilityCommands: {
          ".": {
            "benchmark:smoke": ["bun", "run", "bench:smoke"],
          },
        },
      }),
    );

    const plan = planChecks({ root, tier: "dependency-update" });
    expect(plan.checks.map((check) => check.capability)).toEqual([
      "lint",
      "dependencies:audit",
      "benchmark:smoke",
    ]);
    expect(plan.checks.at(-1)?.command).toEqual(["bun", "run", "bench:smoke"]);
    expect(plan.missing).toEqual([
      { capability: "test:integration", component: "fixture", optional: true },
    ]);
  });

  test("plans, executes, and reports repository-owned progressive tiers", () => {
    const root = repository();
    const report = join(root, "reports", "progressive.json");
    const progressiveCapabilities = [
      "test:e2e:smoke",
      "test:accessibility",
      "test:visual",
      "package:check",
    ] as const satisfies Capability[];
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { progressive: progressiveCapabilities },
        capabilityCommands: {
          ".": Object.fromEntries(
            progressiveCapabilities.map((capability) => [
              capability,
              ["node", "-e", "process.exit(0)"],
            ]),
          ),
        },
      }),
    );

    const plan = planChecks({ root, tier: "progressive" });
    expect(plan.checks.map((item) => item.capability)).toEqual(progressiveCapabilities);

    const result = runPlan({ root, tier: "progressive", strict: true });
    expect(result.status).toBe("passed");
    writeReport(result, report);

    const reported = JSON.parse(readFileSync(report, "utf8"));
    expect(reported.status).toBe("passed");
    expect(reported.data.results.map((item: { capability: string }) => item.capability)).toEqual(
      progressiveCapabilities,
    );
  });

  test("reports undeclared progressive capabilities as unavailable", () => {
    const root = repository();
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { accessibility: ["test:accessibility"] },
        optionalCapabilities: ["test:accessibility"],
      }),
    );

    const plan = planChecks({ root, tier: "accessibility" });
    expect(plan.missing).toEqual([
      { capability: "test:accessibility", component: "fixture", optional: true },
    ]);
    expect(checkCapability(root, "test:accessibility").status).toBe("unavailable");
  });

  test("stops a validation tier after the first failed check", () => {
    const root = repository();
    const marker = join(root, "should-not-run");
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        tiers: { failFast: ["lint", "typecheck"] },
        capabilityCommands: {
          ".": {
            lint: ["node", "-e", "process.exit(1)"],
            typecheck: [
              "node",
              "-e",
              `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`,
            ],
          },
        },
      }),
    );

    const result = runPlan({ root, tier: "failFast" });
    expect(result.status).toBe("failed");
    expect((result.data.results as unknown[]).length).toBe(1);
    expect(existsSync(marker)).toBe(false);
  });

  test("rejects contradictory required and optional capability policy", () => {
    const root = repository();
    writeFileSync(
      join(root, ".coding-tooling.json"),
      JSON.stringify({
        schemaVersion: 1,
        requiredCapabilities: ["lint"],
        optionalCapabilities: ["lint"],
      }),
    );

    expect(() => planChecks({ root, tier: "fast" })).toThrow(
      "lint cannot be both required and optional",
    );
  });
});

function reportEnvelope(
  status: "failed" | "passed",
  marker: string,
): ResultEnvelope<Record<string, unknown>> {
  return {
    schemaVersion: 1,
    operation: "run",
    status,
    durationMs: 17,
    data: {
      results: [
        {
          processStatus: status,
          exitCode: status === "failed" ? 1 : 0,
          stdout: `raw stdout ${marker}\n`,
          stderr: `raw stderr ${marker}\n`,
        },
      ],
    },
    diagnostics: [],
  };
}

function reportArtifactBytes(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name);
    return entry.isDirectory() ? reportArtifactBytes(path) : [readFileSync(path, "utf8")];
  });
}

describe("validation report preservation", () => {
  test("a partial legacy archival write cannot poison evidence preservation on retry", () => {
    const directory = mkdtempSync(join(tmpdir(), "coding-tooling-report-partial-archive-"));
    try {
      const path = join(directory, "report.json");
      const original = `  ${JSON.stringify(reportEnvelope("failed", "original partial-write evidence"))}\n\n`;
      const passed = reportEnvelope("passed", "retry after archival I/O failure");
      writeFileSync(path, original);
      const child = spawnSync(
        process.execPath,
        [
          "--eval",
          `
        import * as fs from "node:fs";
        import { mock } from "bun:test";
        const real = { ...fs };
        const original = ${JSON.stringify(original)};
        const path = ${JSON.stringify(path)};
        const passed = ${JSON.stringify(passed)};
        let injected = false;
        mock.module("node:fs", () => ({
          ...real,
          writeFileSync(target, data, options) {
            if (!injected && (typeof data === "string" || Buffer.isBuffer(data)) &&
                data.toString() === original && target !== path) {
              injected = true;
              real.writeFileSync(target, original.slice(0, 23), options);
              throw Object.assign(new Error("injected archival I/O failure"), { code: "EIO" });
            }
            return real.writeFileSync(target, data, options);
          },
        }));
        const { writeReport } = await import(${JSON.stringify(join(import.meta.dir, "../src/core.ts"))});
        let firstErrorCode;
        try { writeReport(passed, path); } catch (error) { firstErrorCode = error.code; }
        const aliasAfterFailure = real.readFileSync(path, "utf8");
        writeReport(passed, path);
        console.log(JSON.stringify({ injected, firstErrorCode, aliasAfterFailure }));
      `,
        ],
        { encoding: "utf8" },
      );

      expect(child.status).toBe(0);
      expect(JSON.parse(child.stdout)).toEqual({
        injected: true,
        firstErrorCode: "EIO",
        aliasAfterFailure: original,
      });
      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(passed);
      expect(reportArtifactBytes(directory)).toContain(original);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("retains exact failed raw evidence while the requested report path becomes the latest result", () => {
    const directory = mkdtempSync(join(tmpdir(), "coding-tooling-report-history-"));
    try {
      const path = join(directory, "report.json");
      const failedBytes = `  ${JSON.stringify(reportEnvelope("failed", "original failure"))}\n\n`;
      writeFileSync(path, failedBytes);
      const passed = reportEnvelope("passed", "successful retry");

      writeReport(passed, path);

      expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(passed);
      expect(reportArtifactBytes(directory)).toContain(failedBytes);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("retains every previous report without collisions when saves share the same clock instant", () => {
    const directory = mkdtempSync(join(tmpdir(), "coding-tooling-report-collisions-"));
    const clock = spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    try {
      const path = join(directory, "report.json");
      const previousBytes: string[] = [];
      for (const marker of ["first failure", "second failure", "first pass", "latest pass"]) {
        if (existsSync(path)) {
          previousBytes.push(readFileSync(path, "utf8"));
        }
        writeReport(reportEnvelope(marker.includes("failure") ? "failed" : "passed", marker), path);
        const saved = reportArtifactBytes(directory);
        for (const previous of previousBytes) {
          expect(saved).toContain(previous);
        }
        expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(
          reportEnvelope(marker.includes("failure") ? "failed" : "passed", marker),
        );
      }
      expect(new Set(reportArtifactBytes(directory)).size).toBe(4);
    } finally {
      clock.mockRestore();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")(
    "the latest report keeps an existing mode and new reports use normal creation permissions",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "coding-tooling-report-mode-"));
      const previousUmask = process.umask(0o022);
      try {
        const created = join(directory, "created.json");
        writeReport(reportEnvelope("passed", "new report"), created);
        expect(statSync(created).mode & 0o777).toBe(0o644);

        const existing = join(directory, "existing.json");
        writeFileSync(existing, `${JSON.stringify(reportEnvelope("failed", "shared"))}\n`);
        chmodSync(existing, 0o640);
        writeReport(reportEnvelope("passed", "retry"), existing);
        expect(statSync(existing).mode & 0o777).toBe(0o640);
      } finally {
        process.umask(previousUmask);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "a save that cannot publish in its directory preserves the complete current report",
    () => {
      const directory = mkdtempSync(join(tmpdir(), "coding-tooling-report-save-failure-"));
      const path = join(directory, "report.json");
      const original = `${JSON.stringify(reportEnvelope("failed", "irreplaceable failure"))}\n`;
      try {
        writeFileSync(path, original, { mode: 0o600 });
        // Existing-file writes remain permitted; creating/replacing directory entries does not.
        chmodSync(directory, 0o500);

        expect(() => writeReport(reportEnvelope("passed", "unpublished retry"), path)).toThrow();
        expect(readFileSync(path, "utf8")).toBe(original);
      } finally {
        chmodSync(directory, 0o700);
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );
});
