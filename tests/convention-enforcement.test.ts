import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  previewConventionEnforcement,
  runConventionChecks,
} from "../src/convention-enforcement.ts";
import { discoverComponents } from "../src/core.ts";

function repository(manifest: Record<string, unknown> = {}): string {
  const root = mkdtempSync(join(tmpdir(), "coding-tooling-conventions-"));
  writeFileSync(
    join(root, "package.json"),
    `${JSON.stringify({ name: "fixture", ...manifest }, null, 2)}\n`,
  );
  mkdirSync(join(root, "src"));
  return root;
}

function enforce(root: string, name: string, enforcement: Record<string, unknown>): void {
  const directory = join(root, ".conventions", "modules", "fixture");
  mkdirSync(directory, { recursive: true });
  writeFileSync(
    join(directory, `${name}.json`),
    `${JSON.stringify({ schemaVersion: 1, ruleId: name, enforcement }, null, 2)}\n`,
  );
}

describe("installed convention enforcement", () => {
  test("accepts Bun repositories and rejects conflicting package-manager locks", () => {
    const root = repository({ packageManager: "bun@1.4.0" });
    writeFileSync(join(root, "bun.lock"), "");
    enforce(root, "BUN-001", { kind: "builtin", check: "bun-default" });

    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(join(root, "package-lock.json"), "{}");
    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("conflicting lockfile");
  });

  test("pre-2026-11-23 snapshots accept a Bun repository with or without packageManager", () => {
    const missing = repository();
    writeFileSync(join(missing, "bun.lock"), "");
    enforce(missing, "BUN-001", { kind: "builtin", check: "bun-default" });
    expect(runConventionChecks(missing, discoverComponents(missing)).status).toBe("passed");

    const loose = repository({ packageManager: "bun@1" });
    writeFileSync(join(loose, "bun.lock"), "");
    enforce(loose, "BUN-001", { kind: "builtin", check: "bun-default" });
    expect(runConventionChecks(loose, discoverComponents(loose)).status).toBe("passed");

    const other = repository({ packageManager: "npm@10.0.0" });
    writeFileSync(join(other, "bun.lock"), "");
    enforce(other, "BUN-001", { kind: "builtin", check: "bun-default" });
    expect(runConventionChecks(other, discoverComponents(other)).diagnostics[0]?.message).toContain(
      "packageManager must name Bun",
    );
  });

  test("bun-latest accepts a Bun repository without packageManager and rejects any pin", () => {
    const latest = repository();
    writeFileSync(join(latest, "bun.lock"), "");
    enforce(latest, "BUN-001", { kind: "builtin", check: "bun-latest" });
    expect(runConventionChecks(latest, discoverComponents(latest)).status).toBe("passed");

    const pinned = repository({ packageManager: "bun@1.4.0" });
    writeFileSync(join(pinned, "bun.lock"), "");
    enforce(pinned, "BUN-001", { kind: "builtin", check: "bun-latest" });
    const failed = runConventionChecks(pinned, discoverComponents(pinned));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("remove packageManager (bun@1.4.0)");
  });

  test("requires used environment variables in the nearest .env.example", () => {
    const root = repository();
    writeFileSync(join(root, "src", "config.ts"), "export const value = process.env.API_URL;\n");
    enforce(root, "ENV-003", { kind: "builtin", check: "env-example" });

    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");

    writeFileSync(join(root, ".env.example"), "# API_URL=\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });

  test("does not treat ambient host and CI variables as repository environment contract", () => {
    const root = repository();
    writeFileSync(
      join(root, "src", "ambient.ts"),
      "export const ci = process.env.CI;\nexport const home = process.env.HOME;\nexport const nodeEnv = process.env.NODE_ENV;\nexport const nextPhase = process.env.NEXT_PHASE;\nexport const config = process.env.XDG_CONFIG_HOME;\nexport const extensions = process.env.PATHEXT;\nexport const dev = import.meta.env.DEV && import.meta.env.MODE;\n",
    );
    writeFileSync(
      join(root, "src", "ambient.rs"),
      'fn cache() { let _ = std::env::var_os("XDG_CACHE_HOME"); }\n',
    );
    enforce(root, "ENV-003", { kind: "builtin", check: "env-example" });

    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(
      join(root, "src", "ambient.ts"),
      "export const ci = process.env.CI;\nexport const api = process.env.API_URL;\n",
    );
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");

    writeFileSync(join(root, "src", "ambient.ts"), "export const mode = process.env.MODE;\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");
  });

  test("requires actionable TODO syntax and rejects FIXME", () => {
    const root = repository();
    const source = join(root, "src", "thing.ts");
    enforce(root, "REPO-010", { kind: "builtin", check: "todo-format" });

    writeFileSync(source, `export const url = "https://example.test/TODO";\n`);
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(source, "// TODO make retry limit configurable\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");

    writeFileSync(source, "// TODO: make retry limit configurable\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(source, "// TODO: [coding-tooling:generated-test] replace generated scaffold\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(source, "// TODO(#123): make retry limit configurable\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(source, "// FIXME: retry limit\n");
    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("instead of FIXME");

    writeFileSync(source, "export {};\n");
    const commonjsTypeScript = join(root, "src", "common.cts");
    writeFileSync(commonjsTypeScript, "// FIXME: commonjs typescript behavior\n");
    const ctsFailed = runConventionChecks(root, discoverComponents(root));
    expect(ctsFailed.status).toBe("failed");
    expect(ctsFailed.diagnostics[0]?.message).toContain("instead of FIXME");
    rmSync(commonjsTypeScript);

    const fixtures = join(root, "fixtures");
    mkdirSync(fixtures);
    writeFileSync(join(fixtures, "legacy.ts"), "// FIXME: fixture parser input\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });

  test("requires portable UTF-8 LF text, including fixtures", () => {
    const root = repository();
    const source = join(root, "src", "thing.ts");
    enforce(root, "REP-011", { kind: "builtin", check: "text-hygiene" });

    writeFileSync(source, "export const value = 1;\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");

    writeFileSync(source, "export const value = 1;\r\n");
    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("use LF line endings");

    writeFileSync(source, "export const value = 1;\n");
    const fixtures = join(root, "fixtures");
    mkdirSync(fixtures);
    writeFileSync(join(fixtures, "input.txt"), "fixture input\r\n");
    const fixtureFailed = runConventionChecks(root, discoverComponents(root));
    expect(fixtureFailed.status).toBe("failed");
    expect(fixtureFailed.diagnostics[0]?.message).toContain(
      "fixtures/input.txt: use LF line endings",
    );

    writeFileSync(join(fixtures, "input.txt"), "fixture input\n");
    const dist = join(root, "dist");
    mkdirSync(dist);
    writeFileSync(join(dist, "index.js"), "export const built = true;\r\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });

    const trackedOutputFailed = runConventionChecks(root, discoverComponents(root));
    expect(trackedOutputFailed.status).toBe("failed");
    expect(trackedOutputFailed.diagnostics[0]?.message).toContain(
      "dist/index.js: use LF line endings",
    );

    writeFileSync(join(dist, "index.js"), "export const built = true;\n");
    const submodule = join(root, "vendor", "module");
    mkdirSync(submodule, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: submodule });
    writeFileSync(join(submodule, "README.md"), "fixture\n");
    execFileSync("git", ["add", "."], { cwd: submodule });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.invalid",
        "commit",
        "-qm",
        "fixture",
      ],
      { cwd: submodule },
    );
    const submoduleSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: submodule,
      encoding: "utf8",
    }).trim();
    execFileSync(
      "git",
      ["update-index", "--add", "--cacheinfo", "160000," + submoduleSha + ",vendor/module"],
      { cwd: root },
    );

    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });

  test("ignores retired action pin enforcement in installed convention snapshots", () => {
    const root = repository();
    const workflows = join(root, ".github", "workflows");
    mkdirSync(workflows, { recursive: true });
    const workflow = join(workflows, "validate.yml");
    enforce(root, "GIT-004", { kind: "builtin", check: "ci-action-pins" });

    writeFileSync(workflow, "steps:\n  - uses: actions/checkout@v6\n");
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });

  test("rejects symlinks that escape the repository", () => {
    const root = repository();
    const link = join(root, "src", "outside");
    enforce(root, "REPO-012", { kind: "builtin", check: "symlink-boundaries" });

    symlinkSync(join(tmpdir(), "outside-target"), link);
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");

    rmSync(link);
    writeFileSync(join(root, "src", "inside.ts"), "export {};\n");
    symlinkSync("inside.ts", link);
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });

  test("rejects case-colliding repository paths", () => {
    const root = repository();
    enforce(root, "REPO-013", { kind: "builtin", check: "case-portability" });
    writeFileSync(join(root, "src", "User.ts"), "export {};\n");
    writeFileSync(join(root, "src", "user.ts"), "export {};\n");

    const caseVariants = readdirSync(join(root, "src")).filter(
      (name) => name.toLowerCase() === "user.ts",
    );
    if (caseVariants.length < 2) {
      return;
    }

    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("case-insensitive filesystems");
  });

  test("rejects case-colliding directory segments with stable diagnostic ordering", () => {
    const root = repository();
    enforce(root, "REPO-013", { kind: "builtin", check: "case-portability" });
    mkdirSync(join(root, "foo"), { recursive: true });
    try {
      mkdirSync(join(root, "Foo"));
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") {
        return;
      }
      throw error;
    }
    writeFileSync(join(root, "Foo", "a.ts"), "export {};\n");
    writeFileSync(join(root, "foo", "b.ts"), "export {};\n");

    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("Foo and foo");
  });

  test("still checks untracked working-tree paths after Git initialization", () => {
    const root = repository();
    enforce(root, "REPO-013", { kind: "builtin", check: "case-portability" });
    execFileSync("git", ["init", "-q"], { cwd: root });
    mkdirSync(join(root, "foo"), { recursive: true });
    try {
      mkdirSync(join(root, "Foo"));
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") {
        return;
      }
      throw error;
    }
    writeFileSync(join(root, "Foo", "a.ts"), "export {};\n");
    writeFileSync(join(root, "foo", "b.ts"), "export {};\n");

    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("Foo and foo");
  });

  test("checks tracked case collisions inside ignored output directories", () => {
    const root = repository();
    enforce(root, "REPO-013", { kind: "builtin", check: "case-portability" });
    const dist = join(root, "dist");
    mkdirSync(join(dist, "foo"), { recursive: true });
    try {
      mkdirSync(join(dist, "Foo"));
    } catch (error) {
      if ((error as { code?: string }).code === "EEXIST") {
        return;
      }
      throw error;
    }
    writeFileSync(join(dist, "Foo", "a.ts"), "export {};\n");
    writeFileSync(join(dist, "foo", "b.ts"), "export {};\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });

    const failed = runConventionChecks(root, discoverComponents(root));
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics[0]?.message).toContain("dist/Foo and dist/foo");
  });

  test("requires Vitest execution kind in filenames and scripts", () => {
    const root = repository({
      scripts: { "test:unit": "vitest run" },
      devDependencies: { vitest: "1" },
    });
    const generic = join(root, "src", "thing.test.ts");
    writeFileSync(generic, "export {};\n");
    enforce(root, "VITEST-001", { kind: "builtin", check: "vitest-kinds" });

    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("failed");

    rmSync(generic);
    writeFileSync(join(root, "src", "thing.unit.test.ts"), "export {};\n");
    for (const kind of ["e2e", "visual", "storybook"]) {
      writeFileSync(join(root, "src", `page.${kind}.spec.ts`), "export {};\n");
    }
    expect(runConventionChecks(root, discoverComponents(root)).status).toBe("passed");
  });
});

describe("convention enforcement preview", () => {
  test("runs clippy rules and counts their diagnostics; a missing lockfile is unavailable", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-tooling-clippy-preview-"));
    try {
      writeFileSync(
        join(root, "Cargo.toml"),
        '[package]\nname = "probe"\nversion = "0.1.0"\nedition = "2021"\n',
      );
      mkdirSync(join(root, "src"));
      writeFileSync(
        join(root, "src", "lib.rs"),
        "pub fn first(values: &[u8]) -> u8 {\n    *values.first().unwrap()\n}\n",
      );
      const rule = {
        schemaVersion: 1,
        ruleId: "RUST-002",
        enforcement: {
          kind: "clippy",
          technologies: ["rust"],
          args: ["clippy", "--frozen", "--", "-D", "clippy::unwrap_used"],
        },
      };
      const preview = () => previewConventionEnforcement(root, discoverComponents(root), [rule])[0];

      expect(preview()).toMatchObject({ ruleId: "RUST-002", status: "unavailable" });

      execFileSync("cargo", ["generate-lockfile", "--offline"], { cwd: root, stdio: "ignore" });
      expect(preview()).toMatchObject({
        status: "failed",
        violations: 1,
        sample: [expect.stringContaining("src/lib.rs:2:")],
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 120_000);
});
