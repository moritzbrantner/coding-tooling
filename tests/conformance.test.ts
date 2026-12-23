import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

import { conformanceReport } from "../src/conformance.ts";
import { walkFiles } from "../src/shared.ts";
import { isolateConventions } from "./convention-fixture.ts";

function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "coding-tooling-conformance-"));
  writeJson(join(root, "package.json"), {
    name: "fixture",
    scripts: { lint: "node -e process.exit(0)" },
  });
  return root;
}

function configureTooling(root: string, command = "node"): void {
  writeJson(join(root, ".coding-tooling.json"), {
    schemaVersion: 1,
    tiers: { fast: ["lint"] },
    requiredCapabilities: ["lint"],
    capabilityCommands: {
      ".": {
        lint: [command, "-e", "process.exit(0)"],
      },
    },
  });
}

const conventions = isolateConventions();

function installConventions(root: string): void {
  conventions.install(root, "base");
}

function snapshot(root: string): Array<[string, string]> {
  return walkFiles(root, 20)
    .sort()
    .map((path) => [relative(root, path).replaceAll("\\", "/"), readFileSync(path, "utf8")]);
}

function findings(result: ReturnType<typeof conformanceReport>) {
  return result.data.findings as Array<{
    code: string;
    status: string;
    severity: string;
    conventionId?: string;
  }>;
}

describe("repository conformance report", () => {
  test("recognizes explicit root capabilities without a language component", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-tooling-componentless-conformance-"));
    configureTooling(root);
    installConventions(root);
    const before = snapshot(root);

    const result = conformanceReport({ root });

    expect(result.status).toBe("passed");
    expect(result.data.components).toEqual([
      expect.objectContaining({ kind: "repository", path: ".", technologies: [] }),
    ]);
    expect(findings(result).map(({ code }) => code)).not.toContain(
      "repository-components-unavailable",
    );
    expect(snapshot(root)).toEqual(before);
  });

  test("reports invalid componentless configuration instead of inventing a scope", () => {
    const root = mkdtempSync(join(tmpdir(), "coding-tooling-invalid-repository-conformance-"));
    writeJson(join(root, ".coding-tooling.json"), {
      schemaVersion: 1,
      capabilityCommands: { ".": { "package:check": [] } },
    });
    installConventions(root);
    const result = conformanceReport({ root });
    expect(result.status).toBe("failed");
    expect(result.data.components).toEqual([]);
    expect(findings(result).map(({ code }) => code)).toContain("tooling-config-invalid");
  });

  test("reports missing configuration without throwing", () => {
    const root = repository();

    const result = conformanceReport({ root });

    expect(result.operation).toBe("conformance");
    expect(result.status).toBe("failed");
    expect(findings(result).map((finding) => finding.code)).toContain("tooling-config-missing");
    expect(findings(result).map((finding) => finding.code)).toContain(
      "conventions-manifest-missing",
    );
  });

  test("reports invalid tooling configuration distinctly", () => {
    const root = repository();
    installConventions(root);
    writeJson(join(root, ".coding-tooling.json"), { schemaVersion: 2 });

    const result = conformanceReport({ root });

    expect(result.status).toBe("failed");
    expect(findings(result)).toContainEqual(
      expect.objectContaining({ code: "tooling-config-invalid", status: "failed" }),
    );
  });

  test("reports a configured clean repository as passed with environment adoption visible", () => {
    const root = repository();
    configureTooling(root);
    installConventions(root);

    const result = conformanceReport({ root });

    expect(result.status).toBe("passed");
    expect(result.data.reportVersion).toBe(1);
    expect(result.data.tools).toEqual([{ name: "node", status: "passed" }]);
    expect(findings(result)).toEqual([
      expect.objectContaining({
        code: "environment-v1-not-adopted",
        status: "unavailable",
        severity: "advisory",
      }),
    ]);
    expect(result.data.environment).toEqual(
      expect.objectContaining({ adopted: false, configPresent: false, scriptPresent: false }),
    );
    expect(result.data.conventions).toEqual(
      expect.objectContaining({
        manifestPresent: true,
        selectedModules: ["base"],
      }),
    );
  });

  test("distinguishes unavailable tools from failed checks", () => {
    const root = repository();
    configureTooling(root, "coding-tooling-command-that-does-not-exist");
    installConventions(root);

    const result = conformanceReport({ root });

    expect(result.status).toBe("unavailable");
    expect(findings(result)).toContainEqual(
      expect.objectContaining({ code: "tool-unavailable", status: "unavailable" }),
    );
  });

  test("reports installed convention failures with stable convention IDs", () => {
    const root = repository();
    configureTooling(root);
    mkdirSync(join(root, "src"));
    writeFileSync(join(root, "src", "index.ts"), "// TODO fix this later\n");
    conventions.enforce(root, "REPO-010", { kind: "builtin", check: "todo-format" });

    const result = conformanceReport({ root });

    expect(result.status).toBe("failed");
    expect(findings(result)).toContainEqual(
      expect.objectContaining({
        code: "convention-enforcement-failed",
        status: "failed",
        conventionId: "REPO-010",
      }),
    );
  });

  test("does not mutate tracked or untracked repository files", () => {
    const root = repository();
    configureTooling(root);
    installConventions(root);
    writeFileSync(join(root, "notes.txt"), "keep me\n");
    const before = snapshot(root);

    conformanceReport({ root });

    expect(snapshot(root)).toEqual(before);
  });
});
