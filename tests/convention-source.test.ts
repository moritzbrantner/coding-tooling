import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { conformanceReport } from "../src/conformance.ts";
import {
  conventionRequiredCapabilities,
  installedEnforcementRuleIds,
  runConventionChecks,
} from "../src/convention-enforcement.ts";
import {
  conventionInstallRoot,
  conventionRegistryCommand,
  resolvedConventionModules,
} from "../src/convention-registry.ts";
import { discoverComponents } from "../src/core.ts";
import { foundationAudit } from "../src/foundation-audit.ts";
import { generatorCatalog } from "../src/generators.ts";
import { isolateConventions } from "./convention-fixture.ts";

const conventions = isolateConventions();
let workspace: string;
let source: string;
let target: string;

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function enforcement(tiers: string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    ruleId: "BASE-001",
    enforcement: { kind: "capability", capability: "typecheck", tiers },
  });
}

beforeEach(() => {
  workspace = mkdtempSync(join(tmpdir(), "convention-source-"));
  source = join(workspace, "source");
  target = join(workspace, "nested", "target");
  write(source, "README.md", "# Conventions\n");
  write(source, "principles/README.md", "## BASE-001 — Be explicit\n\n- State it.\n");
  write(source, "conventions/README.md", "# General conventions\n");
  write(source, "technologies/README.md", "## EXTRA-001 — Extra rule\n");
  write(source, "principles/BASE-001.json", enforcement(["quick"]));
  write(
    source,
    "registry/registry.json",
    JSON.stringify({
      schemaVersion: 1,
      modules: {
        base: { sources: ["principles/README.md"], assets: ["principles/BASE-001.json"] },
        extra: { sources: ["technologies/README.md"], dependencies: ["base"] },
      },
    }),
  );
  write(
    target,
    "conventions.json",
    JSON.stringify({ schemaVersion: 1, registry: "coding-agent-conventions", modules: ["base"] }),
  );
  conventions.use(source);
});

afterEach(() => {
  rmSync(workspace, { recursive: true, force: true });
});

describe("rules read from the shared source", () => {
  test("follow the current source without writing to the repository", () => {
    expect(installedEnforcementRuleIds(target)).toEqual(["BASE-001"]);
    expect(conventionRequiredCapabilities(target, "quick")).toEqual(["typecheck"]);
    expect(readdirSync(target)).toEqual(["conventions.json"]);

    const first = conventionInstallRoot(target)!;
    expect(first.startsWith(process.env.XDG_CACHE_HOME!)).toBe(true);
    write(source, "README.md", "# Conventions, unrelated edit\n");
    expect(conventionInstallRoot(target)).toBe(first);

    write(source, "principles/BASE-001.json", enforcement(["full"]));
    expect(conventionInstallRoot(target)).not.toBe(first);
    expect(conventionRequiredCapabilities(target, "quick")).toEqual([]);
    expect(conventionRequiredCapabilities(target, "full")).toEqual(["typecheck"]);
  });

  test("report an error instead of skipping rules when the source is unavailable", () => {
    delete process.env.CODING_AGENT_CONVENTIONS_ROOT;
    for (const read of [
      conventionInstallRoot,
      resolvedConventionModules,
      installedEnforcementRuleIds,
      generatorCatalog,
    ]) {
      expect(() => read(target)).toThrow("coding-agent-conventions is unavailable");
    }
    expect(conventionRegistryCommand("check", [], { root: target }).status).toBe("error");
  });

  test("init, add and check write only the selection", () => {
    rmSync(join(target, "conventions.json"));
    const init = conventionRegistryCommand("init", ["base"], { root: target });
    expect(init).toMatchObject({
      status: "passed",
      data: { modules: ["base"], resolvedModules: ["base"], changed: true },
    });

    const add = conventionRegistryCommand("add", ["extra"], { root: target });
    expect(add).toMatchObject({
      status: "passed",
      data: { requestedModules: ["base", "extra"], changed: true },
    });
    expect(conventionRegistryCommand("add", ["extra"], { root: target }).data.changed).toBe(false);
    expect(JSON.parse(readFileSync(join(target, "conventions.json"), "utf8")).modules).toEqual([
      "base",
      "extra",
    ]);

    const check = conventionRegistryCommand("check", [], { root: target });
    expect(check.status).toBe("passed");
    expect(readFileSync(String(check.data.index), "utf8")).toContain("BASE-001");
    expect(readdirSync(target)).toEqual(["conventions.json"]);
  });
});

describe("a copy of the rules in the repository", () => {
  test.each([".conventions/index.md", "conventions.lock.json"])(
    "fails the check, conformance and the foundation audit: %s",
    (path) => {
      write(target, path, "{}\n");
      const check = conventionRegistryCommand("check", [], { root: target });
      expect(check.status).toBe("failed");
      expect(check.diagnostics).toEqual([
        {
          code: "conventions-copy-committed",
          message: expect.stringContaining("Delete .conventions and conventions.lock.json"),
        },
      ]);

      const conformance = conformanceReport({ root: target });
      expect(conformance.status).toBe("failed");
      expect(conformance.diagnostics.map((item) => item.code)).toContain(
        "conventions-copy-committed",
      );

      const audited = (
        foundationAudit(target).data.components as Record<
          string,
          { status: string; diagnostics: { code?: string }[] }
        >
      ).conventions!;
      expect(audited.status).toBe("invalid");
      expect(audited.diagnostics.map((item) => item.code)).toEqual(["conventions-copy-committed"]);
    },
  );

  test("enforces nothing without a conventions.json", () => {
    const rule = {
      schemaVersion: 1,
      ruleId: "REPO-010",
      enforcement: { kind: "builtin", check: "todo-format" },
    };
    write(target, ".conventions/modules/fixture/REPO-010.json", JSON.stringify(rule));
    write(target, "src/index.ts", "// FIXME: would fail REPO-010\n");
    rmSync(join(target, "conventions.json"));
    expect(conventionInstallRoot(target)).toBeUndefined();
    expect(resolvedConventionModules(target)).toEqual([]);
    expect(installedEnforcementRuleIds(target)).toEqual([]);
    expect(runConventionChecks(target, discoverComponents(target)).results).toEqual([]);
    expect(conventionRegistryCommand("check", [], { root: target }).diagnostics[0]?.code).toBe(
      "conventions-manifest-missing",
    );
  });

  test("an invalid conventions.json is an error, not a repository without rules", () => {
    write(target, "conventions.json", '{"schemaVersion":1}\n');
    expect(() => conventionInstallRoot(target)).toThrow("conventions.json is invalid");
    expect(() => resolvedConventionModules(target)).toThrow("conventions.json is invalid");
    expect(() => installedEnforcementRuleIds(target)).toThrow("conventions.json is invalid");
    expect(conventionRegistryCommand("check", [], { root: target }).status).toBe("failed");
  });
});
